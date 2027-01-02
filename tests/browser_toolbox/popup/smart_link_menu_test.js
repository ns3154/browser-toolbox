// SPDX-License-Identifier: GPL-3.0-or-later
// 仅使用合成文档、浏览器 API 替身和内存剪贴板，不启动浏览器。
import assert from "node:assert/strict";
import vm from "node:vm";
import { JSDOM } from "jsdom";

// 与生产菜单共用激活状态、选区能力及旧配置校验，避免手写注册表漏掉新契约。
import "../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../lib/browser_toolbox/tools/tool_registry.js";

globalThis.chrome = {
  runtime: { id: "test", getURL: (path) => `chrome-extension://test/${path}` },
};
await import("../../../background_scripts/browser_toolbox/tools/tool_context_menu_manager.js");
const { ToolContextMenuManager, SMART_LINK_IDS } = globalThis.BrowserToolboxToolContextMenuManager;

function menuFixture() {
  const state = {
    tab: {
      id: 7,
      windowId: 3,
      incognito: false,
      active: true,
      url: "https://site.test/page",
      title: "页面标题",
      status: "complete",
    },
    frame: { documentId: "top-1", url: "https://site.test/page", documentLifecycle: "active" },
    child: { documentId: "child-1", url: "https://frame.test/", documentLifecycle: "active" },
    win: { id: 3, incognito: false, focused: true, type: "normal" },
    settings: {
      general: { enabled: true },
      tools: { enabled: true, contextMenu: { enabled: true, toolIds: ["json.format"] } },
      effectiveModules: { enabled: true },
    },
    title: "第一次文字",
    sent: [],
    opened: [],
    created: [],
    reads: 0,
  };
  const listeners = {};
  const contextMenus = {
    onClicked: { addListener: (listener) => listeners.clicked = listener },
    onShown: { addListener: (listener) => listeners.shown = listener },
    onHidden: { addListener: (listener) => listeners.hidden = listener },
    create: (properties) => state.created.push(properties),
    removeAll: (done) => {
      state.created.length = 0;
      done();
    },
    update: (id, properties, done) => {
      state.updates.push({ id, ...properties });
      done();
    },
    refresh: async () => {
      state.refreshes++;
    },
  };
  state.updates = [];
  state.refreshes = 0;
  globalThis.chrome = {
    runtime: { id: "test", getURL: (path) => `chrome-extension://test/${path}` },
    storage: {
      local: {
        get: async () => {
          state.reads++;
          return {
            browserToolboxLinkCopySingleFormat: "url",
            browserToolboxLinkCopyStripTracking: true,
          };
        },
      },
    },
    tabs: {
      get: async () => ({ ...state.tab }),
      sendMessage: async (...args) => {
        state.sent.push(args);
        return { title: state.title };
      },
    },
    webNavigation: {
      getFrame: async ({ frameId }) => ({ ...(frameId === 0 ? state.frame : state.child) }),
    },
    windows: { get: async () => ({ ...state.win }) },
  };
  globalThis.BrowserToolboxLinkShare = {
    open: async (request) => {
      state.opened.push(request);
      return { ok: true };
    },
  };
  const repository = {
    getSettings: () => state.settings,
    ensureLoaded: async () => state.settings,
    getEffectiveSettings: () => state.settings,
  };
  const manager = new ToolContextMenuManager({ contextMenus, settingsRepository: repository });
  const info = {
    menuItemId: SMART_LINK_IDS.link,
    pageUrl: state.tab.url,
    frameId: 0,
    linkUrl: "https://target.test/same",
  };
  return { state, manager, info, listeners };
}

Deno.test("单父菜单保留选区工具，格式仅在可安全识别的普通环境读取", async () => {
  const { state, manager, listeners } = menuFixture();
  assert.equal(await manager.reconcile(), true);
  assert.equal(state.created.filter((entry) => !entry.parentId).length, 1);
  assert.ok(
    state.created.some((entry) => entry.id === "browser-toolbox.configured-tool.json.format"),
  );
  assert.deepEqual(state.created.find((entry) => entry.id === SMART_LINK_IDS.link).contexts, [
    "link",
  ]);
  assert.ok(
    state.created.find((entry) => entry.id === SMART_LINK_IDS.page).contexts.includes("selection"),
  );
  await listeners.shown({}, { incognito: false });
  assert.equal(state.reads, 1);
  assert.ok(
    state.updates.some((entry) => entry.id === SMART_LINK_IDS.link && entry.title.includes("URL")),
  );
  listeners.hidden();
  await manager.titleUpdates;
  assert.ok(state.updates.at(-2).title === "Copy link");
  await listeners.shown({}, { incognito: true });
  await listeners.shown({}, {});
  assert.equal(state.reads, 1);
  assert.ok(state.updates.at(-2).title.includes("Markdown"));
  assert.ok(state.refreshes >= 2);
});

Deno.test("单父菜单按原顺序保留旧配置，新增代码美化须显式勾选", async () => {
  const { state, manager } = menuFixture();
  const legacy = ["codec.transform", "text.diff", "json.format"];
  for (const ids of [legacy, [], ["code.format", ...legacy], legacy]) {
    state.settings.tools.contextMenu.toolIds = [...ids];
    const before = structuredClone(state.settings);
    assert.equal(await manager.reconcile(), true);
    const roots = state.created.filter((entry) => !entry.parentId);
    assert.equal(roots.length, 1);
    const configured = state.created.filter((entry) =>
      entry.id.startsWith("browser-toolbox.configured-tool.")
    );
    assert.deepEqual(
      configured.map((entry) => entry.id),
      ids.map((id) => "browser-toolbox.configured-tool." + id),
    );
    assert(configured.every((entry) => entry.parentId === roots[0].id));
    assert(state.created.some((entry) => entry.id === "browser-toolbox.tool.code.format"));
    assert.deepEqual(state.settings, before);
  }
});

Deno.test("同址不同文字只使用本次回执，当前页与同址链接明确区分", async () => {
  const { state, manager, info } = menuFixture();
  await manager.handleClick(info, { ...state.tab });
  state.title = "第二次文字";
  await manager.handleClick(info, { ...state.tab });
  assert.deepEqual(state.opened.map((entry) => entry.item.title), ["第一次文字", "第二次文字"]);
  assert.ok(state.opened.every((entry) => entry.isPage === false && entry.preview === false));
  assert.ok(
    state.sent.every((entry) => entry[1].url === info.linkUrl && entry[2].documentId === "top-1"),
  );
  state.title = "省略顶层 frameId";
  const withoutFrameId = { ...info };
  delete withoutFrameId.frameId;
  await manager.handleClick(withoutFrameId, { ...state.tab });
  assert.equal(state.opened.at(-1).item.title, "省略顶层 frameId");
  state.title = state.tab.title;
  await manager.handleClick({
    ...info,
    menuItemId: SMART_LINK_IDS.linkPreview,
    linkUrl: state.tab.url,
  }, { ...state.tab });
  assert.equal(state.opened.at(-1).isPage, false);
  assert.equal(state.opened.at(-1).preview, true);
  await manager.handleClick(
    { menuItemId: SMART_LINK_IDS.page, pageUrl: state.tab.url, frameId: 0 },
    { ...state.tab },
  );
  assert.equal(state.opened.at(-1).isPage, true);
  assert.equal(state.opened.at(-1).item.url, state.tab.url);
});

Deno.test("无监听、超时、图片和子框架只回退目标主机名", async () => {
  const { state, manager, info } = menuFixture();
  chrome.tabs.sendMessage = async () => {
    throw new Error("无内容脚本");
  };
  await manager.handleClick(info, { ...state.tab });
  chrome.tabs.sendMessage = () => new Promise(() => {});
  await manager.handleClick(info, { ...state.tab });
  chrome.tabs.sendMessage = async () => {
    throw new Error("不应从其他框架取字");
  };
  await manager.handleClick({
    ...info,
    srcUrl: "https://images.test/a.png",
    mediaType: "image",
    linkText: "不应使用图片文字",
  }, { ...state.tab });
  await manager.handleClick({
    ...info,
    frameId: 2,
    frameUrl: state.child.url,
    linkText: "不应借框架文字",
  }, { ...state.tab });
  assert.deepEqual(state.opened.map((entry) => entry.item.title), Array(4).fill("target.test"));
});

Deno.test("点击后的来源代次、窗口、权限、站点或会话失效均停止", async () => {
  for (
    const invalidate of [
      (s) => s.tab.active = false,
      (s) => s.tab.hidden = true,
      (s) => s.tab.pendingUrl = s.tab.url,
      (s) => s.win.focused = false,
      (s) => s.win.type = "popup",
      (s) => s.tab.incognito = true,
      (s) => s.settings.tools.contextMenu.enabled = false,
      (s) => s.settings.tools.enabled = false,
      (s) => s.settings.effectiveModules.enabled = false,
      (s) => s.frame.documentLifecycle = "cached",
      (s) => s.frame.documentId = "",
    ]
  ) {
    const { state, manager, info } = menuFixture();
    const original = { ...state.tab };
    invalidate(state);
    await manager.handleClick(info, original);
    assert.equal(state.opened.length, 0);
  }
  const { state, manager, info } = menuFixture();
  chrome.tabs.sendMessage = async () => {
    state.frame.documentId = "same-url-reload";
    return { title: "旧文字" };
  };
  await manager.handleClick(info, { ...state.tab });
  assert.equal(state.opened.length, 0);
  const next = menuFixture();
  let calls = 0;
  chrome.webNavigation.getFrame = async ({ frameId }) => {
    if (frameId === 0) return { ...next.state.frame };
    return { ...next.state.child, documentId: ++calls === 1 ? "child-1" : "child-2" };
  };
  await next.manager.handleClick({ ...next.info, frameId: 2, frameUrl: next.state.child.url }, {
    ...next.state.tab,
  });
  assert.equal(next.state.opened.length, 0);
});

Deno.test("缺少顶层或子框架身份时只打开无输入的扩展提示页", async () => {
  for (const child of [false, true]) {
    for (const incognito of [false, true]) {
      const { state, manager, info } = menuFixture();
      state.tab.incognito = state.win.incognito = incognito;
      const created = [];
      chrome.tabs.create = async (options) => { created.push(options); return { id: 42 }; };
      if (child) delete state.child.documentId;
      else delete state.frame.documentId;
      const click = child ? { ...info, frameId: 2, frameUrl: state.child.url } : info;
      const result = await manager.handleClick(click, { ...state.tab });
      assert.deepEqual(result, { ok: false, code: "SOURCE_CHANGED", noticeOpened: true });
      assert.deepEqual(created, [{ url: "chrome-extension://test/pages/link_share.html", windowId: 3 }]);
      assert.deepEqual(state.sent, []);
      assert.deepEqual(state.opened, []);
    }
  }
});

Deno.test("身份缺失后窗口或活动页变化时不借用别的页面提示", async () => {
  for (const change of [
    (s) => s.tab.active = false,
    (s) => s.win.focused = false,
    (s) => s.win.incognito = true,
    (s) => s.tab.url = "https://other.test/",
  ]) {
    const { state, manager, info } = menuFixture();
    const original = { ...state.tab };
    const created = [];
    chrome.tabs.create = async (options) => created.push(options);
    chrome.webNavigation.getFrame = async () => {
      await Promise.resolve();
      change(state);
      return { url: original.url };
    };
    const result = await manager.handleClick(info, original);
    assert.deepEqual(result, { ok: false, code: "SOURCE_CHANGED" });
    assert.deepEqual(created, []);
    assert.deepEqual(state.sent, []);
    assert.deepEqual(state.opened, []);
  }
});

Deno.test("无法读取文档身份或文档发生变化时显示无敏感数据的提示", async () => {
  for (const failure of ["throw", "reload"]) {
    const { state, manager, info } = menuFixture();
    const created = [];
    chrome.tabs.create = async (options) => { created.push(options); return { id: 42 }; };
    if (failure === "throw") chrome.webNavigation.getFrame = async () => { throw new Error("disabled"); };
    else chrome.tabs.sendMessage = async () => { state.frame.documentId = "new-document"; return { title: "旧文字" }; };
    const result = await manager.handleClick(info, { ...state.tab });
    assert.equal(result.ok, false);
    assert.equal(result.noticeOpened, true);
    assert.deepEqual(created, [{ url: "chrome-extension://test/pages/link_share.html", windowId: 3 }]);
    assert.deepEqual(state.opened, []);
  }
});

Deno.test("无输入的扩展提示页展示既有来源不可用文案", async () => {
  const { LinkShare } = await import("../../../background_scripts/browser_toolbox/page_actions/link_share.js");
  menuFixture();
  const service = new LinkShare(chrome);
  const claim = service.claim({
    id: "test", frameId: 0, tab: { id: 42 }, url: "chrome-extension://test/pages/link_share.html",
  });
  service.finishWaiting(42, null);
  const result = await claim;
  assert.equal(result.ok, false);
  const source = (await Deno.readTextFile(new URL("../../../pages/popup/link_share.js", import.meta.url)))
    .replace(/^import .*;\n/gm, "");
  const dom = new JSDOM('<p id="status"></p><button id="review" hidden></button>');
  const message = "来源不可用或已变化，请从原页面重新发起。";
  let createdCopy = false;
  const sandbox = {
    document: dom.window.document,
    window: dom.window,
    chrome: { runtime: { sendMessage: async () => result } },
    BrowserToolboxI18n: { applyStoredLocale: async () => {}, message: () => message },
    BrowserToolboxTheme: { applyStoredTheme: async () => {}, watchTheme: () => {} },
    createLinkCopy: () => { createdCopy = true; },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(source, sandbox, { filename: "link_share.js" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(dom.window.document.querySelector("#status").textContent, message);
  assert.equal(dom.window.document.querySelector("#review").hidden, true);
  assert.equal(createdCopy, false);
});

async function mouseFixture() {
  const code = await Deno.readTextFile(
    new URL("../../../content_scripts/mouse/mouse_controller.js", import.meta.url),
  );
  let now = 1000;
  class FakeDate extends Date {
    static now() {
      return now;
    }
  }
  const sandbox = {
    Date: FakeDate,
    setTimeout,
    clearTimeout,
    vimiumDomTestsAreRunning: true,
    chrome: { runtime: { id: "test" } },
    BrowserToolboxGestureRecognizer: { format: (pattern) => pattern.join(">") },
    BrowserToolboxCommandInvocation: {
      createInvocation: (commandName, options, source, context, count) =>
        ({ commandName, options, source, context, count }),
      createResult: (ok, code) => ({ ok, code }),
      ERROR_CODES: { COMMAND_CANCELLED: "COMMAND_CANCELLED", EXTENSION_CONTEXT_LOST: "EXTENSION_CONTEXT_LOST" },
    },
  };
  vm.runInNewContext(code, sandbox, { filename: "mouse_controller.js" });
  const win = { getComputedStyle: () => ({ display: "inline", visibility: "visible" }) };
  win.top = win;
  const doc = {
    location: { href: "https://site.test/page" },
    visibilityState: "visible",
    defaultView: win,
  };
  sandbox.window = win;
  const controller = new sandbox.BrowserToolboxMouseController(doc);
  controller.settings = {
    general: { enabled: true },
    mouse: { triggerButton: 2 },
    tools: { enabled: true, contextMenu: { enabled: true } },
    effectiveModules: { enabled: true },
  };
  controller.settingsReady = true;
  function event(title, url = "https://target.test/same") {
    const anchor = {
      tagName: "A",
      href: url,
      innerText: title,
      isConnected: true,
      getClientRects: () => [{}],
      closest: (selector) => selector === "a[href]" ? anchor : null,
    };
    return {
      isTrusted: true,
      button: 2,
      target: anchor,
      defaultPrevented: false,
      composedPath: () => [anchor],
    };
  }
  return { sandbox, controller, doc, win, event, advance: (ms) => now += ms };
}

Deno.test("模拟可信事件只消费一次，同址替换、超时、编辑区和停用均清除", async () => {
  const { controller, doc, event, advance, sandbox } = await mouseFixture();
  controller.onContextMenu(event("甲"));
  controller.onContextMenu(event("乙"));
  assert.equal(controller.consumeSmartLinkContext("https://target.test/same").title, "乙");
  assert.equal(controller.consumeSmartLinkContext("https://target.test/same"), null);
  controller.onContextMenu(event("旧文字"));
  assert.equal(controller.consumeSmartLinkContext("https://target.test/other"), null);
  controller.onContextMenu(event("超时"));
  advance(10000);
  assert.equal(controller.consumeSmartLinkContext("https://target.test/same"), null);
  controller.onContextMenu(event("https://target.test/same"));
  assert.equal(controller.smartLinkContext, null);
  const edit = event("表单文字");
  edit.target.isContentEditable = true;
  controller.onContextMenu(edit);
  assert.equal(controller.smartLinkContext, null);
  const image = event("不能从图片借字");
  const anchor = image.target;
  image.target = { closest: (selector) => selector.includes("img") ? {} : null };
  image.composedPath = () => [image.target, anchor];
  controller.onContextMenu(image);
  assert.equal(controller.smartLinkContext, null);
  controller.guard = { shouldSuppress: () => true, consume() {} };
  const gesture = event("被手势接管");
  gesture.preventDefault = () => gesture.defaultPrevented = true;
  gesture.stopPropagation = () => {};
  controller.onContextMenu(gesture);
  assert.equal(gesture.defaultPrevented, true);
  assert.equal(controller.smartLinkContext, null);
  controller.guard = null;
  controller.onContextMenu(event("待撤销"));
  controller.onKeyDown({ isTrusted: true, key: "ContextMenu" });
  assert.equal(controller.smartLinkContext, null);
  controller.onContextMenu(event("失效"));
  controller.settings.tools.contextMenu.enabled = false;
  assert.equal(controller.consumeSmartLinkContext("https://target.test/same"), null);
  controller.settings.tools.contextMenu.enabled = true;
  controller.onContextMenu(event("旧文档"));
  doc.location.href = "https://site.test/changed";
  assert.equal(controller.consumeSmartLinkContext("https://target.test/same"), null);
  sandbox.window.top = {};
  controller.onContextMenu(event("子框架"));
  assert.equal(controller.smartLinkContext, null);
  controller.clearSmartLinkContext();
});

Deno.test("表单和穿过 shadow root 的受保护路径不暂存链接文字", async () => {
  const { controller, win } = await mouseFixture();
  const document = new JSDOM("<!doctype html><body></body>").window.document;
  win.getComputedStyle = (node) => ({
    display: node.style?.display || "inline",
    visibility: node.style?.visibility || "visible",
    opacity: node.style?.opacity || "",
  });
  const makeAnchor = (parent) => {
    const anchor = document.createElement("a");
    anchor.href = "https://target.test/same";
    anchor.innerText = "普通链接文字";
    anchor.getClientRects = () => [{}];
    parent.append(anchor);
    return anchor;
  };
  const send = (target, path) => controller.onContextMenu({
    isTrusted: true, button: 2, target, defaultPrevented: false, composedPath: () => path,
  });
  for (const attributes of [
    ["form", ""], ["div", "inert"], ["div", "hidden"], ["div", "aria-hidden"],
    ["div", "textbox"], ["div", "TEXTBOX"], ["div", "CodeMirror"], ["div", "transparent"],
    ["button", ""],
  ]) {
    const [tag, kind] = attributes;
    const wrapper = document.createElement(tag);
    if (["inert", "hidden"].includes(kind)) wrapper.setAttribute(kind, "");
    if (kind === "aria-hidden") wrapper.setAttribute(kind, "true");
    if (kind.toLowerCase() === "textbox") wrapper.setAttribute("role", kind);
    if (kind === "CodeMirror") wrapper.className = kind;
    if (kind === "transparent") wrapper.style.opacity = "0";
    document.body.append(wrapper);
    const host = document.createElement("span");
    wrapper.append(host);
    const root = host.attachShadow({ mode: "open" });
    const anchor = makeAnchor(root);
    send(host, [anchor, root, host, wrapper, document.body]);
    assert.equal(controller.smartLinkContext, null, `${tag}:${kind}`);
    wrapper.remove();
  }
  const normal = makeAnchor(document.body);
  send(normal, [normal, document.body]);
  assert.equal(controller.consumeSmartLinkContext(normal.href).title, "普通链接文字");
});

Deno.test("手势拦截的首次右键不取字，再次允许原生菜单时才取字", async () => {
  const f = await mouseFixture();
  const guardCode = await Deno.readTextFile(new URL("../../../content_scripts/mouse/context_menu_guard.js", import.meta.url));
  vm.runInNewContext(guardCode, f.sandbox);
  const guard = f.controller.guard = new f.sandbox.BrowserToolboxContextMenuGuard();
  guard.startPendingGesture();
  const blocked = f.event("首次");
  blocked.preventDefault = () => blocked.defaultPrevented = true;
  blocked.stopPropagation = () => {};
  f.controller.onContextMenu(blocked);
  assert.equal(blocked.defaultPrevented, true);
  assert.equal(f.controller.smartLinkContext, null);
  guard.armNativeMenuRetry({ x: 10, y: 10 }, 400);
  f.controller.onPointerDown({ isTrusted: true, button: 2, clientX: 10, clientY: 10 });
  const allowed = f.event("第二次");
  f.controller.onContextMenu(allowed);
  assert.equal(allowed.defaultPrevented, false);
  assert.equal(f.controller.consumeSmartLinkContext("https://target.test/same").title, "第二次");
  assert.equal(f.controller.consumeSmartLinkContext("https://target.test/same"), null);
});

Deno.test("复制页手势只由顶层内容脚本发起，子框架不猜顶层文档", async () => {
  const f = await mouseFixture();
  const messages = [];
  f.sandbox.chrome.runtime.sendMessage = async (message) => {
    messages.push(message);
    return { ok: true, code: "OK" };
  };
  const binding = { id: "copy", commandName: "BrowserToolbox.copyPageLink", pattern: ["D", "L"], options: {} };
  f.win.top = {};
  const child = await f.controller.dispatchBinding(binding, "mouseGesture", {}, "request-1");
  assert.equal(child.ok, false);
  assert.equal(child.code, "COMMAND_CANCELLED");
  assert.equal(messages.length, 0);
  f.win.top = f.win;
  const top = await f.controller.dispatchBinding(binding, "mouseGesture", {}, "request-2");
  assert.equal(top.ok, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].invocation.requestId, "request-2");
  assert.equal(messages[0].invocation.source.type, "mouseGesture");
});

async function frontendFixture() {
  const source = await Deno.readTextFile(
    new URL("../../../content_scripts/vimium_frontend.js", import.meta.url),
  );
  let focused = true, firefox = false;
  const copies = [], notices = [];
  const runtime = { id: "test", getURL: (path) => `chrome-extension://test/${path}` };
  const sandbox = {
    Mode: class {},
    forTrusted: (value) => value,
    handlerStack: {},
    chrome: { runtime },
    Utils: { isFirefox: () => firefox },
    HUD: { show: (text) => notices.push(text) },
    TextEncoder,
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(`${source}\n;globalThis.testHandleMessage = handleMessage;`, sandbox, {
    filename: "vimium_frontend.js",
  });
  const win = {};
  win.top = win;
  sandbox.window = win;
  sandbox.document = {
    location: { href: "https://site.test/" },
    visibilityState: "visible",
    hasFocus: () => focused,
  };
  sandbox.navigator = {
    userActivation: { isActive: true },
    clipboard: { writeText: async (text) => copies.push(text) },
  };
  const sender = { id: "test", url: runtime.getURL("background_scripts/main.js") };
  const request = {
    handler: "browserToolbox.writeSmartLink",
    text: "甲\u00a0乙",
    successText: "已复制",
  };
  return {
    sandbox,
    sender,
    request,
    copies,
    notices,
    focus: (v) => focused = v,
    firefox: (v) => firefox = v,
  };
}

Deno.test("写入仅接受可信后台及有效激活，保留 NBSP 并以回执报告", async () => {
  const f = await frontendFixture();
  const send = (sender = f.sender) => f.sandbox.testHandleMessage(f.request, sender);
  assert.equal((await send()).ok, true);
  assert.equal(f.copies[0], "甲\u00a0乙");
  assert.deepEqual(f.notices, ["已复制"]);
  for (
    const sender of [
      { id: "other", url: f.sender.url },
      { id: "test", url: "chrome-extension://test/pages/action.html" },
      { id: "test", url: f.sender.url, tab: { id: 1 } },
      { id: "test", url: f.sender.url, documentId: "extension-page" },
      { id: "test" },
    ]
  ) assert.equal((await send(sender)).ok, false);
  const firefoxSender = {
    id: "test",
    url: "chrome-extension://test/_generated_background_page.html",
  };
  assert.equal((await send(firefoxSender)).ok, false);
  f.firefox(true);
  f.sandbox.navigator.userActivation.isActive = false;
  assert.equal((await send(firefoxSender)).ok, false);
  f.sandbox.navigator.userActivation.isActive = false;
  assert.equal((await send()).ok, false);
  f.sandbox.navigator.userActivation.isActive = true;
  f.focus(false);
  assert.equal((await send()).ok, false);
  f.focus(true);
  f.sandbox.navigator.clipboard.writeText = async () => {
    throw new Error("拒绝");
  };
  assert.equal((await send()).ok, false);
  assert.equal(f.copies.length, 1);
  assert.equal(f.notices.length, 1);
});

Deno.test("写入等待时失焦或缺少激活不冒报成功，取字消息同样校验发送方", async () => {
  const f = await frontendFixture();
  f.sandbox.navigator.clipboard.writeText = async () => f.focus(false);
  assert.equal((await f.sandbox.testHandleMessage(f.request, f.sender)).ok, false);
  assert.equal(f.notices.length, 0);
  f.focus(true);
  delete f.sandbox.navigator.userActivation;
  assert.equal((await f.sandbox.testHandleMessage(f.request, f.sender)).ok, false);
  let consumed = 0;
  f.sandbox.BrowserToolboxMouseControllerInstance = {
    consumeSmartLinkContext: () => {
      consumed++;
      return { title: "链接" };
    },
  };
  const request = {
    handler: "browserToolbox.consumeSmartLinkContext",
    url: "https://target.test/",
  };
  assert.equal(
    await f.sandbox.testHandleMessage(request, {
      id: "test",
      url: "chrome-extension://test/pages/action.html",
    }),
    null,
  );
  assert.equal((await f.sandbox.testHandleMessage(request, f.sender)).title, "链接");
  assert.equal(consumed, 1);
});

Deno.test("菜单与实际分享模块接线：有回执直拷，无激活转预览", async () => {
  const f = await frontendFixture();
  const { state, manager, info } = menuFixture();
  f.sandbox.document.location.href = state.tab.url;
  f.sandbox.BrowserToolboxMouseControllerInstance = {
    consumeSmartLinkContext: () => ({ title: "本次链接" }),
  };
  chrome.tabs.sendMessage = async (_tabId, request, target) => {
    assert.equal(target.documentId, "top-1");
    return await f.sandbox.testHandleMessage(request, f.sender);
  };
  let createdPage = null;
  chrome.tabs.get = async (id) => id === 42 ? { ...createdPage } : { ...state.tab };
  chrome.tabs.create = async ({ url, windowId }) => {
    state.tab.active = false;
    createdPage = { id: 42, url, windowId, incognito: false, active: true };
    return { ...createdPage };
  };
  const { LinkShare } = await import("../../../background_scripts/browser_toolbox/page_actions/link_share.js");
  const share = new LinkShare(chrome, {
    message: (key) => key === "linkShareCopied" ? "Copied {format}; removed {removed}" : key,
  });
  globalThis.BrowserToolboxLinkShare = share;
  const direct = await manager.handleClick(info, { ...state.tab });
  assert.equal(direct.code, "OK");
  assert.deepEqual(f.copies, [info.linkUrl]);
  assert.equal(f.notices.length, 1);
  f.sandbox.navigator.userActivation.isActive = false;
  try {
    const preview = await manager.handleClick(info, { ...state.tab });
    assert.equal(preview.code, "INTERACTION_OPENED");
    assert.equal(f.copies.length, 1);
    assert.equal(share.entries.get(42)?.isPage, false);
  } finally {
    share.revoke(42);
  }
});

Deno.test("顶层复制页手势和自定义键绑定发送者文档，失效或缺失时不回退活动页", async () => {
  const { state } = menuFixture();
  await import("../../../lib/utils.js");
  const { KeyMappingsParser } = await import("../../../background_scripts/commands.js");
  await import("../../../lib/browser_toolbox/shared/value_utils.js");
  await import("../../../lib/browser_toolbox/protocol/command_invocation.js");
  await import("../../../lib/browser_toolbox/protocol/message_protocol.js");
  await import("../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js");
  await import("../../../background_scripts/browser_toolbox/commands/command_dispatcher.js");
  await import("../../../background_scripts/browser_toolbox/commands/browser_command_adapter.js");
  const { LinkShare } = await import("../../../background_scripts/browser_toolbox/page_actions/link_share.js");
  const writes = [];
  chrome.tabs.sendMessage = async (_id, request, target) => {
    writes.push({ handler: request.handler, documentId: target.documentId });
    return { ok: true };
  };
  globalThis.BrowserToolboxLinkShare = new LinkShare(chrome, {
    load: async () => ({ format: "markdown", stripTracking: false }),
    message: () => "{format} {removed}",
  });
  const dispatcher = new globalThis.BrowserToolboxCommandDispatcher({
    registry: globalThis.BrowserToolboxCommandRegistry,
    browserAdapter: new globalThis.BrowserToolboxBrowserCommandAdapter({}),
    backgroundCommands: {},
    gestureCoordinator: { isActive: () => true },
  });
  const send = (sender) => dispatcher.dispatch(
    globalThis.BrowserToolboxCommandInvocation.createInvocation(
      "BrowserToolbox.copyPageLink", {}, { type: "mouseGesture" }, { topFrame: true }, 1,
    ),
    sender,
  );
  const sender = { tab: { ...state.tab }, frameId: 0, documentId: "top-1" };
  assert.equal((await send(sender)).ok, true);
  assert.deepEqual(writes, [{ handler: "browserToolbox.writeSmartLink", documentId: "top-1" }]);
  writes.length = 0;
  const mapping = KeyMappingsParser.parse("map z BrowserToolbox.copyPageLink", false);
  assert.deepEqual(mapping.validationErrors, []);
  const key = mapping.keyToRegistryEntry.z;
  const keyInvocation = globalThis.BrowserToolboxCommandInvocation.createV2(
    key.command, key.options || {}, { type: "keyboard" }, { sourceFrameId: 0 }, 1,
    { countProvided: false, identity: { documentId: "top-1", runtimeEpoch: 1, incognito: false } },
  );
  const keySend = (target) => dispatcher.dispatch(keyInvocation, target, { role: "content" });
  const keyResult = await keySend(sender);
  assert.equal(keyResult.ok, true, JSON.stringify(keyResult));
  assert.deepEqual(writes, [{ handler: "browserToolbox.writeSmartLink", documentId: "top-1" }]);
  writes.length = 0;
  const legacyKeyInvocation = globalThis.BrowserToolboxCommandInvocation.createInvocation(
    key.command, key.options || {}, { type: "keyboard" }, { sourceFrameId: 0 }, 1,
  );
  const legacyKeySend = (target) => dispatcher.dispatch(legacyKeyInvocation, target);
  assert.equal((await legacyKeySend(sender)).ok, true);
  assert.deepEqual(writes, [{ handler: "browserToolbox.writeSmartLink", documentId: "top-1" }]);
  writes.length = 0;
  state.frame.documentId = "new-top-document";
  assert.equal((await send(sender)).ok, false);
  assert.equal((await keySend(sender)).ok, false);
  assert.equal((await legacyKeySend(sender)).ok, false);
  assert.equal((await send({ tab: sender.tab, frameId: 0 })).ok, false);
  assert.equal((await send({ frameId: 0, documentId: "top-1" })).ok, false);
  assert.deepEqual(writes, []);
});

Deno.test({
  name: "过期子框架手势不得转用同址新顶层文档",
  async fn() {
    const { state } = menuFixture();
    await import("../../../lib/browser_toolbox/shared/value_utils.js");
    await import("../../../lib/browser_toolbox/protocol/command_invocation.js");
    await import("../../../lib/browser_toolbox/protocol/message_protocol.js");
    await import("../../../background_scripts/browser_toolbox/commands/command_registry_adapter.js");
    await import("../../../background_scripts/browser_toolbox/commands/command_dispatcher.js");
    await import("../../../background_scripts/browser_toolbox/commands/browser_command_adapter.js");
    const { LinkShare } = await import("../../../background_scripts/browser_toolbox/page_actions/link_share.js");
    state.frame.documentId = "new-top-document";
    state.tab.title = "重载后的页面";
    const writes = [];
    chrome.tabs.sendMessage = async (_id, request, target) => {
      writes.push({ handler: request.handler, documentId: target.documentId, text: request.text });
      return { ok: true };
    };
    globalThis.BrowserToolboxLinkShare = new LinkShare(chrome, {
      load: async () => ({ format: "markdown", stripTracking: false }),
      message: () => "{format} {removed}",
    });
    const adapter = new globalThis.BrowserToolboxBrowserCommandAdapter({});
    const invocation = globalThis.BrowserToolboxCommandInvocation.createInvocation(
      "BrowserToolbox.copyPageLink", {}, { type: "mouseGesture" }, { topFrame: false }, 1,
    );
    const dispatcher = new globalThis.BrowserToolboxCommandDispatcher({
      registry: globalThis.BrowserToolboxCommandRegistry,
      browserAdapter: adapter,
      backgroundCommands: {},
      gestureCoordinator: { isActive: (tabId, frameId, requestId) =>
        tabId === state.tab.id && frameId === 2 && requestId === invocation.requestId },
    });
    const result = await dispatcher.dispatch(
      invocation,
      { tab: { ...state.tab, title: "重载前的页面" }, frameId: 2, documentId: "old-child-document" },
    );
    assert.deepEqual(writes, [], "子框架来源未与原顶层文档绑定时不得写入");
    assert.equal(result.ok, false);
  },
});

Deno.test("后台拒绝不明或子框架来源，不查询顶层文档替代", async () => {
  const { state } = menuFixture();
  await import("../../../lib/browser_toolbox/shared/value_utils.js");
  await import("../../../lib/browser_toolbox/protocol/command_invocation.js");
  await import("../../../background_scripts/browser_toolbox/commands/browser_command_adapter.js");
  const adapter = new globalThis.BrowserToolboxBrowserCommandAdapter({});
  const opened = [], queried = [];
  chrome.webNavigation.getFrame = async (request) => {
    queried.push(request);
    return { ...state.frame };
  };
  globalThis.BrowserToolboxLinkShare = {
    open: async (request) => {
      opened.push(request);
      return { ok: true };
    },
  };
  const invalid = [
    { label: "现存子框架手势", type: "mouseGesture", frameId: 2, documentId: "child-1" },
    { label: "子框架自定义键", type: "keyboard", frameId: 2, documentId: "child-1" },
    { label: "子框架伪装文档号", type: "keyboard", frameId: 2, documentId: "top-1" },
    { label: "缺少框架号", type: "mouseGesture", documentId: "top-1" },
    { label: "缺少文档号", type: "keyboard", frameId: 0 },
    { label: "空文档号", type: "mouseGesture", frameId: 0, documentId: "" },
    { label: "错误类型文档号", type: "keyboard", frameId: 0, documentId: 42 },
  ];
  for (const { label, type, ...identity } of invalid) {
    const invocation = globalThis.BrowserToolboxCommandInvocation.createInvocation(
      "BrowserToolbox.copyPageLink", {}, { type }, { topFrame: true }, 1,
    );
    const result = await adapter.execute(invocation, { tab: { ...state.tab }, ...identity });
    assert.equal(result.ok, false, label);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(queried, []);
});

Deno.test("命令面板仅使用后台引用的文档，缺失时不借用发送者文档", async () => {
  const { state } = menuFixture();
  await import("../../../lib/browser_toolbox/shared/value_utils.js");
  await import("../../../lib/browser_toolbox/protocol/command_invocation.js");
  await import("../../../background_scripts/browser_toolbox/commands/browser_command_adapter.js");
  const adapter = new globalThis.BrowserToolboxBrowserCommandAdapter({});
  const opened = [];
  globalThis.BrowserToolboxLinkShare = {
    open: async (request) => {
      opened.push(request);
      return { ok: true };
    },
  };
  const invocation = globalThis.BrowserToolboxCommandInvocation.createInvocation(
    "BrowserToolbox.copyPageLink", {}, { type: "ui" }, {}, 1,
  );
  const sender = {
    tab: { ...state.tab }, frameId: 2, documentId: "panel-document",
    url: chrome.runtime.getURL("pages/command_panel_page.html"),
  };
  let released = 0;
  const valid = () => true;
  const source = {
    tab: { ...state.tab }, documentId: "top-1", valid,
    release: () => released++,
  };
  assert.equal((await adapter.execute(invocation, { ...sender, linkSharePanelSource: source })).ok, true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].documentId, "top-1");
  assert.equal(opened[0].tab.id, state.tab.id);
  assert.equal(opened[0].sourceGuard, valid);
  assert.equal(released, 1);
  opened.length = 0;
  for (const documentId of [undefined, "", null]) {
    const missing = { ...source, documentId };
    assert.equal((await adapter.execute(invocation, { ...sender, linkSharePanelSource: missing })).ok, false);
  }
  assert.equal((await adapter.execute(invocation, { ...sender, linkSharePanelSource: null })).ok, false);
  const gesture = globalThis.BrowserToolboxCommandInvocation.createInvocation(
    "BrowserToolbox.copyPageLink", {}, { type: "mouseGesture" }, {}, 1,
  );
  assert.equal((await adapter.execute(gesture, { ...sender, linkSharePanelSource: source })).ok, false);
  assert.deepEqual(opened, []);
  assert.equal(released, 5);
});
