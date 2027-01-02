// SPDX-License-Identifier: GPL-3.0-or-later
// 在隔离的脚本上下文中测试划词端的短期交接和取消，不启动浏览器。
import vm from "node:vm";

const controller = await Deno.readTextFile(
  new URL("../../../content_scripts/browser_toolbox/smart_selection/smart_selection_surface.js", import.meta.url),
);
const assert = (value, message) => {
  if (!value) throw new Error(message);
};
const flush = async () => {
  for (let index = 0; index < 24; index++) await Promise.resolve();
};

function harness(
  {
    raw = "  免费额度\n",
    available = true,
    clipAvailable = false,
    mode = "confirm",
    sensitive = false,
    incognito = false,
    childFrame = false,
    prerendering = false,
  } = {},
) {
  const events = new Map(), windowEvents = new Map();
  const timers = [];
  const fakeSetTimeout = (fn, delay) => {
    const timer = { fn, delay, cleared: false };
    timers.push(timer);
    return timer;
  };
  const fakeClearTimeout = (timer) => {
    if (timer) timer.cleared = true;
  };
  const add = (map, name, fn) => {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(fn);
  };
  const remove = (map, name, fn) => {
    map.set(name, (map.get(name) || []).filter((listener) => listener !== fn));
  };
  const emit = (map, name, event = {}) => (map.get(name) || []).forEach((fn) => fn(event));
  const state = {
    valid: true,
    raw,
    sensitive,
    available,
    mode,
    focused: true,
    notices: [],
    ports: [],
  };
  const selection = { rangeCount: 1, isCollapsed: false, anchorNode: {}, anchorOffset: 0 };
  const document = {
    hidden: false,
    prerendering,
    hasFocus: () => state.focused,
    addEventListener: (name, fn) => add(events, name, fn),
    removeEventListener: (name, fn) => remove(events, name, fn),
    documentElement: { clientWidth: 800, clientHeight: 600 },
  };
  const settings = {
    general: { enabled: true },
    effectiveModules: { enabled: true, smartSelection: true },
    tools: {
      enabled: true,
      smartSelection: { enabled: true },
      tabFullTextSearch: { enabled: true },
    },
  };
  const settingsClient = {
    settings,
    getSettings: () => settings,
    ensureLoaded: async () => settings,
    addEventListener(fn) {
      state.settingsListener = fn;
    },
  };
  const source = {
    current() {
      return { text: state.raw, rangeText: state.raw, previousElement: null };
    },
    valid(snapshot, _document, options = {}) {
      return Boolean(
        snapshot && state.valid && snapshot.text === state.raw &&
          (!selection.isCollapsed || options.allowCollapsed),
      );
    },
    pointInside: () => true,
    anchor: () => ({ left: 50, top: 100, bottom: 120, selectionTop: 100 }),
    viewport: () => ({ width: 800, height: 600 }),
    watchHandoff(_snapshot, _document, callback) {
      state.mutation = () => {
        state.valid = false;
        callback();
      };
      return true;
    },
    unwatchHandoff() {
      state.mutation = null;
    },
    release() {},
  };
  let requestNumber = 0;
  class UIComponent {
    constructor() {
      this.iframeElement = {
        classList: { add() {}, remove() {} },
        style: { setProperty() {} },
        getBoundingClientRect: () => ({ width: 380, height: 200 }),
      };
      this.shadowDOM = { activeElement: null };
      this.messages = [];
      state.ui = this;
    }
    async load(_url, _style, callback) {
      this.handler = callback;
    }
    async show(data) {
      this.data = data;
      this.showing = true;
      return true;
    }
    async hide() {
      this.showing = false;
    }
    postMessage(data) {
      this.messages.push(data);
    }
    destroy() {
      this.disposed = true;
      this.showing = false;
    }
  }
  const runtime = {
    id: "test-extension",
    onMessage: {
      addListener(fn) {
        state.onMessage = fn;
      },
    },
    connect() {
      const messages = [], disconnected = [];
      const port = {
        sent: [],
        onMessage: { addListener: (fn) => messages.push(fn) },
        onDisconnect: { addListener: (fn) => disconnected.push(fn) },
        postMessage(message) {
          if (this.disconnected) throw new Error("CLOSED");
          this.sent.push(message);
          if (message.action === "source") {
            queueMicrotask(() =>
              this.emit({
                id: message.id,
                ok: true,
                sensitive: state.sensitive,
                localSearchAvailable: state.available,
                clipAvailable,
                localSearchMode: state.mode,
              })
            );
          }
        },
        emit(message) {
          for (const listener of messages) listener(message);
        },
        disconnect() {
          if (this.disconnected) return;
          this.disconnected = true;
          for (const listener of disconnected) listener();
        },
      };
      state.ports.push(port);
      return port;
    },
  };
  const context = {
    document,
    location: { protocol: "https:", href: "https://selection.invalid/" },
    chrome: { runtime },
    BrowserToolboxSettingsRuntimeClientInstance: settingsClient,
    BrowserToolboxRuntimeHostInstance: {
      state: "active",
      runtimeEpoch: 7,
      context: { documentId: "doc-1", incognito },
    },
    BrowserToolboxSmartSelectionSource: source,
    BrowserToolboxCommandInvocation: { requestId: () => `id-${++requestNumber}` },
    BrowserToolboxI18n: { message: (key) => key },
    HUD: { show: (key) => state.notices.push(key) },
    UIComponent,
    TextEncoder,
    Date,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    queueMicrotask,
    requestAnimationFrame: (fn) => queueMicrotask(fn),
    getComputedStyle: () => ({ display: "block" }),
    getSelection: () => selection,
    addEventListener: (name, fn) => add(windowEvents, name, fn),
    removeEventListener: (name, fn) => remove(windowEvents, name, fn),
  };
  context.window = context;
  context.top = childFrame ? {} : context;
  context.globalThis = context;
  document.defaultView = context;
  vm.runInNewContext(controller, context, { filename: "smart_selection_surface.js" });
  const api = context.BrowserToolboxSmartSelection;
  async function open() {
    assert(await api.open({ trigger: "keyboard" }), "应打开有效选区浮窗");
    return state.ui;
  }
  function action(name) {
    state.ui.handler({
      data: {
        name: "smartSelectionAction",
        interactionId: state.ui.data.interactionId,
        action: name,
      },
    });
  }
  return {
    state,
    document,
    settings,
    selection,
    context,
    api,
    open,
    action,
    events,
    windowEvents,
    event: (name, value) => emit(events, name, value),
    windowEvent: (name, value) => emit(windowEvents, name, value),
    port: () => state.ports.at(-1),
    fireTimer(delay) {
      const timer = timers.find((item) => !item.cleared && item.delay === delay);
      assert(timer, `缺少 ${delay} 毫秒定时器`);
      timer.cleared = true;
      timer.fn();
    },
  };
}

Deno.test("子帧不安装交互监听或设置订阅，保留鼠标接口和菜单响应", async () => {
  const h = harness({ childFrame: true });
  assert(!h.events.size && !h.windowEvents.size && !h.state.settingsListener, "子帧不应订阅");
  for (
    const name of [
      "captureDrag",
      "cancelDrag",
      "moveDrag",
      "finishDrag",
      "capturePanel",
      "cancelPanel",
      "beforePanelFocus",
      "afterPanelFocus",
      "open",
      "close",
    ]
  ) {
    assert(typeof h.api[name] === "function", `子帧缺少接口 ${name}`);
  }
  const pointer = {
    isTrusted: true,
    pointerId: 1,
    button: 0,
    pointerType: "mouse",
    clientX: 50,
    clientY: 100,
  };
  assert(!h.api.captureDrag(pointer) && !h.api.capturePanel("panel-1"), "子帧不得捕获拖拽或面板");
  const message = {
    handler: "browserToolbox.openSmartSelection",
    trigger: "contextMenu",
    selectionText: h.state.raw,
  };
  const sender = { id: h.context.chrome.runtime.id };
  let reply;
  const respond = (value) => {
    reply = value;
  };
  assert(h.state.onMessage(message, sender, respond) === true, "普通菜单请求应保留异步响应");
  await flush();
  assert(reply?.ok === false && !h.port(), "子帧应拒绝打开且不传输选区");
  reply = undefined;
  const result = h.state.onMessage({ ...message, selectionTooLarge: true }, sender, respond);
  assert(result === false && reply?.ok === false, "超长选区应同步拒绝");

  // 同一选区和消息在顶层能够打开，排除因输入本身无效而造成的误通过。
  const main = harness({ raw: h.state.raw });
  try {
    assert(main.api.captureDrag(pointer), "顶层应能捕获有效拖拽");
    main.api.cancelDrag();
    assert(main.api.capturePanel("panel-1"), "顶层应能捕获面板选区");
    main.api.cancelPanel("panel-1");
    reply = undefined;
    assert(main.state.onMessage(message, sender, respond) === true, "顶层应接受同一菜单消息");
    await flush();
    assert(reply?.ok === true && main.state.ui?.showing && main.port(), "顶层应成功打开划词浮窗");
  } finally {
    main.api.close();
  }
});

Deno.test("顶层预渲染页激活后可打开划词浮窗并响应交互和设置", async () => {
  const h = harness({ prerendering: true });
  try {
    assert(!await h.api.open({ trigger: "keyboard" }) && !h.port(), "预渲染时不得打开或传输选区");
    h.document.prerendering = false;
    const ui = await h.open();
    h.event("pointerdown", { isTrusted: true });
    assert(!ui.showing, "激活后点击应关闭浮窗");
    const next = await h.open();
    h.settings.general.enabled = false;
    h.state.settingsListener(h.settings);
    assert(!next.showing, "禁用设置应关闭浮窗");
  } finally {
    h.api.close();
  }
});

Deno.test("本地搜索只发送原始选区一次，并在确认目标切焦后复核及清理", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    assert(
      ui.data.localSearchAvailable && ui.data.localSearchMode === "confirm",
      "应传达本地能力和确认模式",
    );
    h.action("localSearch");
    await flush();
    h.action("localSearch");
    await flush();
    const sent = port.sent.filter((message) => message.action === "localSearch");
    assert(
      sent.length === 1 && sent[0].text === "  免费额度\n" &&
        sent[0].identity.documentId === "doc-1" && sent[0].generation > 0,
      "只能发送原文、原身份和当前代次，不得因重复点击重发",
    );
    port.emit({ type: "verifyLocalSelection", nonce: "before", requireActive: true });
    port.emit({ type: "verifyLocalSelection", nonce: "activate", requireActive: false });
    assert(
      port.sent.filter((message) => message.type === "localSelectionVerified").every((message) =>
        message.ok
      ),
      "激活前的有效选区应通过后台挑战",
    );
    h.document.hidden = true;
    h.state.focused = false;
    h.event("visibilitychange");
    assert(
      !port.disconnected && ui.iframeElement.style.visibility === "hidden",
      "预期激活只隐藏浮窗",
    );
    port.emit({ type: "verifyLocalSelection", nonce: "after", requireActive: false });
    assert(
      port.sent.at(-1).type === "localSelectionVerified" && port.sent.at(-1).ok,
      "目标激活后仍需复核原范围和身份",
    );
    port.emit({ id: sent[0].id, ok: true });
    await flush();
    assert(ui.disposed && port.disconnected, "收到成功回执后应释放组件和端口");
  } finally {
    h.api.close();
  }
});

for (const action of ["localSearch", "addClip"]) {
  Deno.test(`${action} 交接切页后的尺寸、滚动和缩放通知不能撤销有效请求`, async () => {
    const h = harness({ clipAvailable: true });
    try {
      h.settings.effectiveModules.tabFullTextSearch = true;
      const ui = await h.open(), port = h.port();
      h.action(action);
      await flush();
      const sent = port.sent.find((message) => message.action === action);
      assert(sent, "应发出交接请求");
      port.emit({ type: "verifyLocalSelection", nonce: "activate", requireActive: false });
      assert(port.sent.at(-1).ok, "切页前必须已通过来源复核");
      h.document.hidden = true;
      h.state.focused = false;
      h.event("visibilitychange");
      let writes = 0;
      ui.iframeElement.style.setProperty = () => writes++;
      ui.handler({
        data: { name: "smartSelectionSize", interactionId: ui.data.interactionId, height: 340 },
      });
      h.windowEvent("scroll");
      h.windowEvent("resize");
      assert(
        !port.disconnected && !ui.disposed && !writes &&
          ui.iframeElement.style.visibility === "hidden" &&
          !port.sent.some((message) => message.type === "cancelLocalSelection"),
        "迟到的布局通知不能重排浮窗或取消已授权交接",
      );
      port.emit({ type: "verifyLocalSelection", nonce: "after", requireActive: false });
      assert(port.sent.at(-1).nonce === "after" && port.sent.at(-1).ok, "仍须应答原选区复核");
      port.emit({ id: sent.id, ok: true });
      await flush();
      assert(
        ui.disposed && port.disconnected &&
          port.sent.filter((message) => message.action === action).length === 1,
        "成功后释放来源，不能重复提交",
      );
    } finally {
      h.api.close();
    }
  });
}

Deno.test("隐藏交接时若来源身份已变，迟到的重新定位仍须取消交接", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    port.emit({ type: "verifyLocalSelection", nonce: "activate", requireActive: false });
    h.document.hidden = true;
    h.state.focused = false;
    h.event("visibilitychange");
    assert(!port.disconnected, "授权切页后保留原请求");
    h.context.BrowserToolboxRuntimeHostInstance.runtimeEpoch++;
    h.windowEvent("resize");
    assert(
      ui.disposed && port.disconnected &&
        port.sent.some((message) => message.type === "cancelLocalSelection"),
      "来源失效必须撤销，不能忽略全部布局通知",
    );
  } finally {
    h.api.close();
  }
});

Deno.test("能力缺失、无痕、敏感与超限选区均不能交接", async () => {
  for (
    const options of [
      { available: false },
      { incognito: true },
      { sensitive: true, mode: "blocked" },
      { raw: "字".repeat(513), mode: "blocked" },
      { raw: " \n ", mode: "blocked" },
      { mode: "unknown" },
    ]
  ) {
    const h = harness(options);
    try {
      const ui = await h.open(), port = h.port();
      h.action("localSearch");
      await flush();
      assert(
        !port.sent.some((message) => message.action === "localSearch"),
        "不可用的选区不能发起交接",
      );
      if (options.available === false || options.incognito || options.mode === "unknown") {
        assert(!ui.data.localSearchAvailable, "缺能力或无痕时必须隐藏入口");
      }
      assert(!port.disconnected, "拒绝本地搜索不能禁用原有划词操作");
    } finally {
      h.api.close();
    }
  }
});

Deno.test("旧版来源缺少短期观察能力时隐藏联动，保留原有划词", async () => {
  const h = harness();
  try {
    delete h.context.BrowserToolboxSmartSelectionSource.watchHandoff;
    const ui = await h.open(), port = h.port();
    assert(!ui.data.localSearchAvailable, "旧版来源不能显示不安全的联动入口");
    h.action("more");
    await flush();
    assert(
      ui.messages.some((message) => message.action === "more" && message.ok) && !port.disconnected,
      "旧版来源仍应保留原有划词操作",
    );
  } finally {
    h.api.close();
  }
});

Deno.test("设置关闭或来源变化会取消交接，普通划词动作仍可保留", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    h.settings.tools.tabFullTextSearch.enabled = false;
    h.state.settingsListener(h.settings);
    await flush();
    assert(
      port.sent.some((message) => message.type === "cancelLocalSelection") && !port.disconnected,
      "关闭搜索须直接取消交接并保留划词端口",
    );
    assert(
      ui.messages.some((message) =>
        message.name === "smartSelectionLocalCapability" && !message.available
      ),
      "关闭搜索时应撤掉浮窗入口",
    );
    h.action("more");
    await flush();
    assert(
      ui.messages.some((message) =>
        message.name === "smartSelectionGrant" && message.action === "more" && message.ok
      ),
      "其他划词动作仍应可用",
    );
  } finally {
    h.api.close();
  }

  const changed = harness();
  try {
    const ui = await changed.open(), port = changed.port();
    changed.action("localSearch");
    await flush();
    port.emit({ type: "verifyLocalSelection", nonce: "activate", requireActive: false });
    changed.state.valid = false;
    changed.event("selectionchange");
    await flush();
    assert(
      ui.disposed && port.disconnected &&
        port.sent.some((message) => message.type === "cancelLocalSelection"),
      "选区变化后必须撤销原引用和交接",
    );
  } finally {
    changed.api.close();
  }

  const raced = harness();
  try {
    const ui = await raced.open(), port = raced.port();
    raced.action("localSearch");
    await flush();
    raced.settings.tools.tabFullTextSearch.enabled = false;
    port.emit({ type: "verifyLocalSelection", nonce: "disabled", requireActive: true });
    await flush();
    assert(
      port.sent.some((message) => message.type === "localSelectionVerified" && !message.ok) &&
        !port.disconnected,
      "设置已关闭但通知尚未送达时也要拒绝，并保留划词",
    );
    raced.action("more");
    await flush();
    assert(
      ui.messages.some((message) => message.action === "more" && message.ok),
      "设置竞态不能让其他划词动作永久忙碌",
    );
  } finally {
    raced.api.close();
  }
});

Deno.test("交接中选中节点变更会立即撤销", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    h.state.mutation();
    assert(
      ui.disposed && port.disconnected &&
        port.sent.some((message) => message.type === "cancelLocalSelection"),
      "范围节点变更时必须立即断开并取消",
    );
  } finally {
    h.api.close();
  }
});

Deno.test("未确认回执不得自动或二次重发，断连时显示提示", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    const sent = port.sent.find((message) => message.action === "localSearch");
    port.emit({ id: sent.id, ok: false, code: "RESULT_UNKNOWN" });
    await flush();
    assert(
      ui.messages.some((message) => message.status === "smartSelectionLocalOutcomeUnknown"),
      "未知结果应提示检查搜索页",
    );
    h.action("localSearch");
    await flush();
    assert(
      port.sent.filter((message) => message.action === "localSearch").length === 1,
      "未知结果不能在同一会话重发",
    );
  } finally {
    h.api.close();
  }

  const broken = harness();
  try {
    await broken.open();
    broken.action("localSearch");
    await flush();
    broken.port().disconnect();
    await flush();
    assert(
      broken.state.notices.includes("smartSelectionLocalOutcomeUnknown"),
      "来源可见时断连应显示未确认提示",
    );
  } finally {
    broken.api.close();
  }
});

Deno.test("隐藏源页失去回执后仅保留提示标记，返回时显示一次", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    port.emit({ type: "verifyLocalSelection", nonce: "arm", requireActive: false });
    h.document.hidden = true;
    h.state.focused = false;
    h.event("visibilitychange");
    port.disconnect();
    await flush();
    assert(ui.disposed && !h.state.notices.length, "后台断连时应释放选区而非在隐藏页消耗提示");
    h.document.hidden = false;
    h.event("visibilitychange");
    assert(!h.state.notices.length, "来源未获得焦点时不能抢焦点显示提示");
    h.state.focused = true;
    h.windowEvent("focus");
    h.windowEvent("focus");
    assert(
      h.state.notices.filter((notice) => notice === "smartSelectionLocalOutcomeUnknown").length ===
        1,
      "用户返回来源页后应显示一次未确认提示",
    );
  } finally {
    h.api.close();
  }
});

Deno.test("三十秒到期撤销交接且保留可见划词，迟到回执不得生效", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    const sent = port.sent.find((message) => message.action === "localSearch");
    h.fireTimer(30000);
    assert(
      !port.disconnected && port.sent.some((message) => message.type === "cancelLocalSelection") &&
        ui.messages.some((message) => message.status === "smartSelectionLocalOutcomeUnknown"),
      "交接授权到期应取消、提示并保留其他划词动作",
    );
    port.emit({ id: sent.id, ok: true });
    await flush();
    assert(!ui.disposed, "迟到的成功回执不能关闭当前划词或恢复交接");
    h.action("more");
    await flush();
    assert(
      ui.messages.some((message) => message.action === "more" && message.ok),
      "超时后仍应能复制等操作",
    );
  } finally {
    h.api.close();
  }
});

Deno.test("二级界面等待期间返回会取消本次交接并丢弃迟到回执", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    const sent = port.sent.find((message) => message.action === "localSearch");
    h.action("back");
    await flush();
    assert(
      port.sent.some((message) => message.type === "cancelLocalSelection") &&
        ui.messages.some((message) => message.action === "back" && message.ok) &&
        !ui.messages.some((message) => message.status === "smartSelectionLocalOutcomeUnknown"),
      "尚未激活目标时主动返回应取消交接，不误报未确认",
    );
    port.emit({ id: sent.id, ok: true });
    await flush();
    assert(!ui.disposed && !port.disconnected, "返回后的迟到回执不能关闭当前划词");
  } finally {
    h.api.close();
  }
});

Deno.test("用户在结果页主动保留旧结果时不提示未确认", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    const sent = port.sent.find((message) => message.action === "localSearch");
    port.emit({ type: "verifyLocalSelection", nonce: "arm", requireActive: false });
    h.document.hidden = true;
    h.state.focused = false;
    h.event("visibilitychange");
    port.emit({ id: sent.id, ok: false, code: "CANCELLED" });
    await flush();
    assert(ui.disposed && port.disconnected, "用户拒绝交接后应释放来源会话");
    h.document.hidden = false;
    h.state.focused = true;
    h.event("visibilitychange");
    h.windowEvent("focus");
    assert(!h.state.notices.length, "用户主动保留旧结果不能误报未确认");
  } finally {
    h.api.close();
  }
});

Deno.test("未获目标激活许可的失焦和身份变化必须关闭并撤销", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    h.action("localSearch");
    await flush();
    h.document.hidden = true;
    h.state.focused = false;
    h.event("visibilitychange");
    assert(ui.disposed && port.disconnected, "武装之前普通切页必须立即关闭");
  } finally {
    h.api.close();
  }

  const changed = harness();
  try {
    const ui = await changed.open(), port = changed.port();
    changed.action("localSearch");
    await flush();
    changed.context.BrowserToolboxRuntimeHostInstance.runtimeEpoch++;
    port.emit({ type: "verifyLocalSelection", nonce: "stale", requireActive: true });
    assert(
      port.sent.some((message) => message.type === "localSelectionVerified" && !message.ok) &&
        port.disconnected && ui.disposed,
      "旧运行代次不能通过后台复核",
    );
  } finally {
    changed.api.close();
  }
});

Deno.test("目标切焦只允许先前记录的同一折叠，新的折叠位置立即撤销", async () => {
  const h = harness();
  try {
    const ui = await h.open(), port = h.port();
    ui.shadowDOM.activeElement = ui.iframeElement;
    ui.smartSelectionFocus.before();
    h.selection.isCollapsed = true;
    ui.smartSelectionFocus.after();
    h.action("localSearch");
    await flush();
    port.emit({ type: "verifyLocalSelection", nonce: "arm", requireActive: false });
    assert(port.sent.at(-1).ok, "应只为已记录的组件切焦折叠武装本次交接");
    h.document.hidden = true;
    h.state.focused = false;
    h.event("visibilitychange");
    ui.shadowDOM.activeElement = null;
    port.emit({ type: "verifyLocalSelection", nonce: "same", requireActive: false });
    assert(port.sent.at(-1).ok && !port.disconnected, "原有折叠位置在目标激活后仍可复核");
    h.selection.anchorOffset++;
    h.event("selectionchange");
    await flush();
    assert(ui.disposed && port.disconnected, "新折叠位置不能被当作预期切焦");
  } finally {
    h.api.close();
  }
});

const pageCode = await Deno.readTextFile(
  new URL("../../../pages/smart_selection/smart_selection_page.js", import.meta.url),
);

async function pageHarness(
  {
    raw = "免费额度",
    diffAvailable = false,
    hasOriginal = false,
    mode = "auto",
    available = true,
    sensitive = false,
    incognito = false,
    results = [],
    width = 380,
    focus = false,
  } = {},
) {
  const events = new Map(), windowEvents = new Map(), pendingFrames = [], sent = [];
  const styleState = { sticky: false };
  const classContains = (node, name) => node.className.split(/\s+/).includes(name);
  class Node {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = "";
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.hidden = false;
      this.textContent = "";
      this.clientHeight = 100;
      this.scrollHeight = 100;
      this.clientTop = 0;
      this.scrollTop = 0;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === "string") continue;
        node.parentElement = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    addEventListener(name, fn) {
      (this.listeners ||= {})[name] = fn;
    }
    getBoundingClientRect() {
      return this.rect?.() || { top: 0, bottom: 100, left: 0, right: 100 };
    }
    focus() {
      document.activeElement = this;
    }
    contains(item) {
      return this === item || this.children.some((child) => child.contains(item));
    }
    closest(selector) {
      if (selector === "button[data-action]" && this.tagName === "BUTTON" && this.dataset.action) {
        return this;
      }
      if (selector === "section.local-search-original") {
        for (let node = this; node; node = node.parentElement) {
          if (node.tagName === "SECTION" && classContains(node, "local-search-original")) {
            return node;
          }
        }
      }
      return null;
    }
    querySelectorAll(selector) {
      const result = [];
      const visit = (node) => {
        const matches = selector === "button[data-action]"
          ? node.tagName === "BUTTON" && Boolean(node.dataset.action)
          : selector === ".preview.summary"
          ? classContains(node, "preview") && classContains(node, "summary")
          : selector === "button:not(:disabled)"
          ? node.tagName === "BUTTON" && !node.disabled
          : false;
        if (matches) result.push(node);
        for (const child of node.children) visit(child);
      };
      visit(this);
      return result;
    }
    querySelector(selector) {
      const matches = (node) =>
        selector === "button"
          ? node.tagName === "BUTTON"
          : selector === ".fold-notice"
          ? classContains(node, "fold-notice")
          : selector === ":scope > details.local-search-original"
          ? node.parentElement === this && node.tagName === "DETAILS" &&
            classContains(node, "local-search-original")
          : selector === "details.local-search-original[open]"
          ? node.tagName === "DETAILS" && classContains(node, "local-search-original") && node.open
          : selector === ":scope > .local-search-outcome"
          ? node.parentElement === this && classContains(node, "local-search-outcome")
          : selector === ":scope > section.local-search-original > .local-search-context"
          ? node.parentElement?.parentElement === this &&
            classContains(node, "local-search-context")
          : selector === "summary"
          ? node.tagName === "SUMMARY"
          : selector === ".preview"
          ? classContains(node, "preview")
          : false;
      const queue = [...this.children];
      while (queue.length) {
        const node = queue.shift();
        if (matches(node)) return node;
        queue.push(...node.children);
      }
      return null;
    }
  }
  const main = new Node("main");
  const document = {
    activeElement: null,
    documentElement: { lang: "" },
    getElementById: () => main,
    createElement: (tag) => new Node(tag),
    createElementNS: (_namespace, tag) => new Node(tag),
    addEventListener(name, listener) {
      events.set(name, listener);
    },
  };
  const context = vm.createContext({
    document,
    innerWidth: width,
    BrowserToolboxI18n: { message: (key) => key, setLocale() {}, locale: () => "zh_CN" },
    BrowserToolboxTheme: { applyTheme() {} },
    BrowserToolboxSmartSelectionCore: {
      analyze: async () => ({ kind: "text", results, toolIds: [] }),
    },
    chrome: { extension: { inIncognitoContext: incognito } },
    requestAnimationFrame: (fn) => pendingFrames.push(fn),
    getComputedStyle: () => ({ position: styleState.sticky ? "sticky" : "static" }),
    addEventListener(name, listener) {
      windowEvents.set(name, listener);
    },
    setTimeout,
    Intl,
  });
  context.window = context;
  const empty = new vm.SyntheticModule([], () => {}, { context });
  await empty.link(() => {});
  await empty.evaluate();
  let handler;
  const messenger = new vm.SyntheticModule(["registerHandler", "postMessage", "init"], function () {
    this.setExport("registerHandler", (fn) => handler = fn);
    this.setExport("postMessage", (message) => sent.push(message));
    this.setExport("init", () => {});
  }, { context });
  const module = new vm.SourceTextModule(pageCode, {
    context,
    importModuleDynamically: async () => empty,
  });
  await module.link((specifier) =>
    specifier.endsWith("ui_component_messenger.js") ? messenger : empty
  );
  await module.evaluate();
  await handler({
    data: {
      name: "activate",
      interactionId: "selection-1",
      raw,
      language: "zh_CN",
      theme: "test",
      incognito,
      sensitive,
      searchAvailable: true,
      diffAvailable,
      hasOriginal,
      localSearchAvailable: available,
      localSearchMode: mode,
      focus,
    },
  });
  function nodes(predicate, root = main) {
    return [root, ...root.children.flatMap((child) => nodes(predicate, child))].filter(predicate);
  }
  function frame() {
    for (const callback of pendingFrames.splice(0)) callback();
  }
  return { main, sent, handler, events, windowEvents, context, styleState, nodes, frame };
}

Deno.test("浮窗普通词先展示原文和本地范围，可信点击一次且不传组件自报文本", async () => {
  const h = await pageHarness();
  const actions = h.nodes((node) =>
    node.tagName === "BUTTON" && node.dataset.action && node.dataset.action !== "close"
  )
    .map((node) => node.dataset.action);
  assert(actions.join(",") === "copyOriginal,quote,localSearch,more", "首层应保持四个高频动作");
  assert(
    h.nodes((node) => node.className.includes("local-search-scope")).length === 1 &&
      h.nodes((node) =>
          node.className.includes("preview summary") && node.textContent === "免费额度"
        ).length === 1,
    "点击之前必须显示原文及本地窗口范围",
  );
  h.frame();
  const details = h.nodes((node) => node.tagName === "DETAILS")[0];
  assert(details.hidden, "短词不应出现重复的展开原文入口");
  const button = h.nodes((node) => node.dataset.action === "localSearch")[0];
  h.events.get("click")({ isTrusted: false, target: button });
  h.events.get("click")({ isTrusted: true, target: button });
  h.events.get("click")({ isTrusted: true, target: button });
  const messages = h.sent.filter((message) => message.name === "smartSelectionAction");
  assert(
    messages.length === 1 && messages[0].action === "localSearch" && !("text" in messages[0]),
    "只接受可信点击，交接原文由来源端派生",
  );
});

Deno.test("仅同窗可对比时提示暂存，更多分组提供对比和清除且不能替换", async () => {
  for (const width of [220, 380]) {
    const h = await pageHarness({ width, diffAvailable: true, hasOriginal: true });
    const notices = () => h.nodes((node) => node.className === "stored-notice");
    const buttons = (action) => h.nodes((node) => node.dataset.action === action);
    assert(
      notices().length === 1 && notices()[0].textContent === "selectionStoredInWindow" &&
        !buttons("clearOriginal").length && !buttons("markOriginal").length,
      "首层只提示窗口暂存状态，不展示摘要、替换或清除",
    );
    await h.handler({
      data: { name: "smartSelectionGrant", interactionId: "selection-1", ok: true, action: "more" },
    });
    const group = notices()[0].parentElement;
    assert(
      group.className === "diff-actions" && group.contains(buttons("compareOriginal")[0]) &&
        group.contains(buttons("clearOriginal")[0]) && !buttons("markOriginal").length,
      "更多中暂存提示和两个动作应在同一组",
    );
    const target = buttons("clearOriginal")[0];
    h.events.get("click")({ isTrusted: false, target });
    assert(!h.sent.some((m) => m.name === "smartSelectionAction"), "合成点击不能清除原文");
    h.events.get("click")({ isTrusted: true, target });
    const sent = h.sent.filter((message) => message.name === "smartSelectionAction");
    assert(
      sent.length === 1 && sent[0].action === "clearOriginal" && !("text" in sent[0]) &&
        !("markId" in sent[0]),
      "清除仅接受可信点击且不由浮窗指定正文或标识",
    );
  }
});

Deno.test("无痕、敏感或能力不可用时隐藏暂存，能力撤回后不残留提示", async () => {
  for (const options of [{ incognito: true }, { sensitive: true }, { diffAvailable: false }, {}]) {
    const h = await pageHarness({ diffAvailable: true, hasOriginal: true, ...options });
    const hidden = () =>
      !h.nodes((node) =>
        node.className === "stored-notice" || node.className === "diff-actions" ||
        node.dataset.action === "compareOriginal"
      ).length;
    if (!Object.keys(options).length) {
      await h.handler({
        data: { name: "smartSelectionLocalCapability", interactionId: "selection-1" },
      });
    }
    assert(hidden(), "首层不能残留暂存提示");
    await h.handler({
      data: { name: "smartSelectionGrant", interactionId: "selection-1", ok: true, action: "more" },
    });
    assert(hidden(), "更多不能泄露原文暂存状态");
  }
});

Deno.test("浮窗隐藏不可用动作，转换候选在更多中展示原文及确认提示", async () => {
  for (
    const options of [{ available: false }, { incognito: true }, { sensitive: true }, {
      mode: "blocked",
    }]
  ) {
    const h = await pageHarness(options);
    assert(
      !h.nodes((node) => node.dataset.action === "localSearch").length,
      "不可用时不能展示搜索按钮",
    );
    if (options.mode === "blocked" || options.sensitive) {
      assert(
        h.nodes((node) => node.className.includes("local-search-blocked")).length === 1,
        "能力可用但选区不可发送时应说明原因",
      );
    }
  }
  const h = await pageHarness({
    raw: "  https://example.invalid/  ",
    mode: "confirm",
    results: [{ id: "decoded", labelKey: "decodedLabel", value: "decoded" }],
  });
  assert(
    !h.nodes((node) => node.dataset.action === "localSearch").length,
    "转换结果首层不应挤掉复制操作",
  );
  await h.handler({
    data: { name: "smartSelectionGrant", interactionId: "selection-1", ok: true, action: "more" },
  });
  assert(
    h.nodes((node) => node.dataset.action === "localSearch").length === 1 &&
      h.nodes((node) => node.className.includes("local-search-confirm-hint")).length === 1 &&
      h.nodes((node) => node.className.includes("local-search-trim-hint")).length === 1 &&
      h.nodes((node) =>
          node.tagName === "PRE" && node.textContent === "  https://example.invalid/  "
        ).length >= 1,
    "更多中应显示待交接的完整原文、处理范围和确认规则",
  );
});

Deno.test("长原文折叠时可展开全文，失能与未知结果保留其他按钮", async () => {
  const raw = "原始词句".repeat(80);
  const h = await pageHarness({ raw });
  const preview = h.nodes((node) => node.className.includes("preview summary"))[0];
  preview.scrollHeight = 180;
  preview.clientHeight = 100;
  h.frame();
  const details = h.nodes((node) => node.tagName === "DETAILS")[0];
  assert(
    !details.hidden &&
      h.nodes((node) => node.tagName === "PRE" && node.textContent === raw).length >= 1,
    "长原文折叠时应允许展开不截断的原文",
  );
  details.open = true;
  h.events.get("keydown")({
    isTrusted: true,
    key: "Escape",
    preventDefault() {},
    stopPropagation() {},
  });
  assert(
    !details.open && !h.sent.some((message) => message.action === "close"),
    "Esc 应先收起展开的原文，而不是关闭浮窗",
  );
  await h.handler({
    data: {
      name: "smartSelectionLocalCapability",
      interactionId: "selection-1",
      available: false,
      mode: "blocked",
    },
  });
  assert(
    !h.nodes((node) => node.dataset.action === "localSearch").length &&
      h.nodes((node) => node.dataset.action === "copyOriginal").length === 1,
    "搜索关闭应只移除搜索，保留原文复制",
  );
  await h.handler({
    data: {
      name: "smartSelectionGrant",
      interactionId: "selection-1",
      ok: false,
      action: "localSearch",
      status: "smartSelectionLocalOutcomeUnknown",
    },
  });
  assert(
    h.nodes((node) =>
      node.className.includes("status") &&
      node.textContent === "smartSelectionLocalOutcomeUnknown"
    ).length === 1,
    "未知回执必须显示可读提示",
  );
});

Deno.test("窄屏将原词和范围放在动作之前，展开与动作处于同一滚动区域", async () => {
  const h = await pageHarness({ raw: "长原文".repeat(80), width: 195, focus: true });
  const section = h.main.children[1];
  assert(
    section.className.includes("local-search-original") &&
      section.children[0].className === "local-search-context" &&
      section.children.some((node) => node.className.includes("actions")) &&
      section.children.some((node) => node.tagName === "DETAILS"),
    "窄屏应保持上下文、展开项和动作的正确顺序",
  );
  const actions = section.children.find((node) => node.className.includes("actions"));
  assert(
    actions.children.some((node) => node.dataset.action === "localSearch") &&
      actions.children.some((node) => node.dataset.action === "more"),
    "末项和搜索动作都要保留",
  );
  assert(
    actions.children.map((node) => node.dataset.action).join(",") ===
        "copyOriginal,localSearch,quote,more" &&
      h.context.document.activeElement === actions.children[0] &&
      actions.children[0].attributes["aria-label"] === "smartSelectionCopyOriginal" &&
      actions.children[0].attributes.title === "smartSelectionCopyOriginal" &&
      actions.children[0].children[0]?.className === "copy-icon" &&
      actions.children[0].children[0]?.attributes["aria-hidden"] === "true" &&
      actions.children[2].attributes["aria-label"] === "smartSelectionQuote" &&
      actions.children[2].attributes.title === "smartSelectionQuote" &&
      actions.children[2].children[0]?.className === "quote-icon" &&
      actions.children[2].children[0]?.attributes["aria-hidden"] === "true",
    "窄屏图标需可读、可获焦并保持复制为首个键盘动作",
  );
});

Deno.test("更多菜单跨窄屏断点时同步调整上下文和动作", async () => {
  const h = await pageHarness({
    mode: "confirm",
    results: [{ id: "decoded", labelKey: "decodedLabel", value: "decoded" }],
  });
  await h.handler({
    data: { name: "smartSelectionGrant", interactionId: "selection-1", ok: true, action: "more" },
  });
  const before = h.main.children.find((node) => node.className.includes("local-search-original"));
  assert(!before.children.some((node) => node.className === "actions"), "宽屏保留原有动作布局");
  h.context.innerWidth = 195;
  h.windowEvents.get("resize")();
  const after = h.main.children.find((node) => node.className.includes("local-search-original"));
  assert(
    after.children.some((node) => node.className === "actions"),
    "窄屏应把动作放入原词的同一滚动区",
  );
});

Deno.test("未确认提示优先显示并保留交互焦点，短词与更多中长词均不能重发", async () => {
  for (
    const options of [
      { width: 195, raw: "免费额度", more: false },
      { width: 380, raw: "免费额度", more: false },
      { width: 195, raw: "长原文".repeat(80), more: true },
      { width: 380, raw: "长原文".repeat(80), more: true },
    ]
  ) {
    const h = await pageHarness({ ...options, mode: options.more ? "confirm" : "auto" });
    if (options.more) {
      await h.handler({
        data: {
          name: "smartSelectionGrant",
          interactionId: "selection-1",
          ok: true,
          action: "more",
        },
      });
    }
    const search = h.nodes((node) => node.dataset.action === "localSearch")[0];
    h.events.get("click")({ isTrusted: true, target: search });
    await h.handler({
      data: {
        name: "smartSelectionGrant",
        interactionId: "selection-1",
        ok: false,
        action: "localSearch",
        status: "smartSelectionLocalOutcomeUnknown",
      },
    });
    const status = h.main.children[1];
    assert(
      status.className.includes("local-search-outcome") && status.attributes.role === "status" &&
        status.textContent === "smartSelectionLocalOutcomeUnknown",
      "完整未确认提示应优先显示且可被读屏获取",
    );
    assert(
      h.context.document.activeElement?.dataset.action ===
        (options.more ? "viewOriginal" : "copyOriginal"),
      "焦点应留在可继续操作的按钮",
    );
    let prevented = false;
    h.events.get("keydown")({
      isTrusted: true,
      key: "Tab",
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    });
    assert(!prevented, "未知结果后不得设置 Tab 陷阱");
    assert(
      !h.nodes((node) => node.dataset.action === "localSearch").length &&
        h.sent.filter((message) => message.action === "localSearch").length === 1,
      "结果未知后不能再显示或自动发送搜索动作",
    );
    if (options.more) {
      await h.handler({
        data: {
          name: "smartSelectionGrant",
          interactionId: "selection-1",
          ok: true,
          action: "viewOriginal",
        },
      });
      assert(
        h.nodes((node) => node.tagName === "PRE" && node.textContent === options.raw).length === 1,
        "错误后仍能查看完整原文",
      );
    }
  }
});

Deno.test("焦点被带内边距的吸顶区域遮挡时按实际矩形滚动并留出焦点环", async () => {
  for (const outcome of [false, true]) {
    const h = await pageHarness({ width: outcome ? 380 : 195 });
    if (outcome) {
      await h.handler({
        data: {
          name: "smartSelectionGrant",
          interactionId: "selection-1",
          ok: false,
          action: "localSearch",
          status: "smartSelectionLocalOutcomeUnknown",
        },
      });
    }
    const pinned = outcome
      ? h.main.children[1]
      : h.nodes((node) => node.className === "local-search-context")[0];
    const target = h.nodes((node) => node.dataset.action === "copyOriginal")[0];
    h.main.clientTop = 1;
    h.main.clientHeight = 167;
    h.main.scrollTop = 100;
    h.main.rect = () => ({ top: 0, bottom: 169, left: 0, right: 160 });
    pinned.rect = () => ({ top: 7, bottom: 77, left: 6, right: 150 });
    target.rect = () => ({
      top: 31.7 + 100 - h.main.scrollTop,
      bottom: 81.7 + 100 - h.main.scrollTop,
      left: 10,
      right: 140,
    });
    h.styleState.sticky = true;
    h.events.get("focusin")({ target });
    assert(
      target.getBoundingClientRect().top >= 81 && h.main.scrollTop < 100,
      "真实矩形重叠应滚开，并保留 4px 焦点环间距",
    );
  }
});

Deno.test("短期观察只撤销选区中的节点或祖先变化，包括不改变 Range 文本的 br", async () => {
  const script = await Deno.readTextFile(
    new URL("../../../content_scripts/browser_toolbox/smart_selection/smart_selection_source.js", import.meta.url),
  );
  let activeObserver;
  class Observer {
    constructor(callback) {
      this.callback = callback;
      this.records = [];
      this.targets = [];
      activeObserver = this;
    }
    observe(node, options) {
      this.targets.push({ node, options });
    }
    takeRecords() {
      return this.records.splice(0);
    }
    disconnect() {
      this.disconnected = true;
    }
    deliver(records) {
      this.callback(records);
    }
  }
  const document = {
    location: { href: "https://selection.invalid/" },
    defaultView: {
      MutationObserver: Observer,
      getComputedStyle: () => ({
        display: "inline",
        visibility: "visible",
        contentVisibility: "visible",
        opacity: "1",
      }),
    },
  };
  function node(type, tag = "") {
    return {
      nodeType: type,
      tagName: tag,
      isConnected: true,
      firstChild: null,
      nextSibling: null,
      getRootNode: () => document,
      getAttribute: () => null,
      hasAttribute: () => false,
      isContentEditable: false,
      classList: { contains: () => false },
      matches: () => false,
      contains(other) {
        for (let current = other; current; current = current.parentNode) {
          if (current === this) return true;
        }
        return false;
      },
    };
  }
  const html = node(1, "HTML"), body = node(1, "BODY"), paragraph = node(1, "P");
  const first = node(3), br = node(1, "BR"), last = node(3), outside = node(1, "I");
  html.firstChild = body;
  body.parentNode = html;
  body.parentElement = html;
  body.firstChild = paragraph;
  paragraph.parentNode = body;
  paragraph.parentElement = body;
  paragraph.firstChild = first;
  for (const item of [first, br, last, outside]) {
    item.parentNode = paragraph;
    item.parentElement = paragraph;
  }
  first.nextSibling = br;
  br.nextSibling = last;
  last.nextSibling = outside;
  const range = {
    collapsed: false,
    commonAncestorContainer: paragraph,
    startContainer: first,
    startOffset: 0,
    endContainer: last,
    endOffset: 1,
    toString: () => "甲乙",
    intersectsNode: (item) => [html, body, paragraph, first, br, last].includes(item),
  };
  const selection = {
    rangeCount: 1,
    isCollapsed: false,
    getRangeAt: () => range,
    toString: () => "甲\n乙",
  };
  document.defaultView.getSelection = () => selection;
  const context = vm.createContext({ Date });
  vm.runInContext(script, context);
  const api = context.BrowserToolboxSmartSelectionSource;
  const snapshot = {
    range,
    text: "甲\n乙",
    rangeText: "甲乙",
    start: first,
    startOffset: 0,
    end: last,
    endOffset: 1,
    url: document.location.href,
    created: Date.now(),
    changed: false,
  };
  let invalidated = 0;
  assert(api.watchHandoff(snapshot, document, () => invalidated++), "应建立短期范围观察器");
  const outsideChange = {
    type: "childList",
    target: paragraph,
    addedNodes: [outside],
    removedNodes: [],
  };
  activeObserver.deliver([outsideChange]);
  assert(!invalidated && api.valid(snapshot, document), "范围外节点更新不能撤销交接");
  activeObserver.deliver([{ type: "attributes", target: outside }]);
  assert(!invalidated && api.valid(snapshot, document), "范围外属性更新不能撤销交接");
  activeObserver.deliver([{
    type: "childList",
    target: paragraph,
    addedNodes: [],
    removedNodes: [br],
  }]);
  assert(
    invalidated === 1 && !api.valid(snapshot, document),
    "移除选中 br 即使 Range 文本不变也要撤销",
  );
  api.unwatchHandoff(snapshot);
  assert(activeObserver.disconnected, "取消或完成后应断开观察器");

  const second = { ...snapshot, changed: false, observer: null, observerFilter: null };
  assert(api.watchHandoff(second, document, () => {}), "应允许下一次独立短期观察");
  activeObserver.records.push({
    type: "childList",
    target: paragraph,
    addedNodes: [],
    removedNodes: [br],
  });
  assert(!api.valid(second, document), "后台复核必须检查尚未投递的选区变更");
  api.unwatchHandoff(second);
});
