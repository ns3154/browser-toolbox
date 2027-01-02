// SPDX-License-Identifier: GPL-3.0-or-later
// 只使用合成文档。首次握手由用例释放，不等待真实时钟或重试消息。
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import vm from "node:vm";

const sources = [];
for (const path of [
  "lib/utils.js",
  "lib/browser_toolbox/shared/value_utils.js",
  "lib/browser_toolbox/protocol/command_invocation.js",
  "lib/browser_toolbox/protocol/message_protocol.js",
  "content_scripts/vimium_frontend.js",
]) {
  sources.push([path, await Deno.readTextFile(new URL("../../../" + path, import.meta.url))]);
}

const start = "https://site.test/start";
const next = "https://site.test/next";

async function fixture(firefox = false, frameId = 0, withKeys = false) {
  const first = Promise.withResolvers();
  const listeners = new Set();
  const reads = [], settings = [], applied = [], commands = [], notices = [], resets = [];
  const location = { href: start };
  const runtime = {
    id: "test",
    getURL: (path) => (firefox ? "moz-extension://test/" : "chrome-extension://test/") + path,
    onMessage: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
  };
  const sender = {
    id: runtime.id,
    url: runtime.getURL(firefox ? "_generated_background_page.html" : "background_scripts/main.js"),
  };
  const response = { frameId, isFirefox: firefox, isEnabledForUrl: true, passKeys: "" };
  const host = {
    state: "initializing",
    runtimeEpoch: 0,
    context: { documentId: "doc-1" },
    markInitializationStage() {},
    prepare: async () => ({}),
    async activate(engine) {
      this.engine = engine;
      this.runtimeEpoch++;
      this.state = "active";
    },
    async deactivate() {
      this.state = "disabled";
    },
    async setEffectiveSettings(snapshot) {
      applied.push(snapshot.url);
    },
  };
  const box = vm.createContext({
    crypto,
    Mode: class {},
    handlerStack: {},
    chrome: { runtime, storage: { session: {} } },
    document: { location, hasFocus: () => frameId === 0 },
    DomUtils: { isTopFrame: () => frameId === 0 },
    Scroller: { reset: () => resets.push(location.href) },
    HUD: { show: (message) => notices.push(message) },
    BrowserToolboxRuntime: { COMPAT_PLAN: {} },
    BrowserToolboxRuntimeHostInstance: host,
    BrowserToolboxDocumentResources: { add() {} },
    BrowserToolboxFrameRuntimeBridgeInstance: {
      initializeFrame() {
        reads.push(location.href);
        return reads.length === 1 ? first.promise : Promise.resolve(response);
      },
    },
    BrowserToolboxSettingsProviderInstance: {
      async load() {
        settings.push(location.href);
        return { revision: 1, url: location.href };
      },
    },
    BrowserToolboxPageCommandExecutorInstance: {
      async execute(invocation) {
        commands.push(invocation.requestId);
        return { ok: true };
      },
      async executeCompatibilityTopFrame() {
        commands.push("top");
        return { ok: true };
      },
    },
  });
  if (withKeys) vm.runInContext(keySources.get("content_scripts/mode.js"), box);
  for (const [filename, source] of sources) vm.runInContext(source, box, { filename });

  // 保留真实的注册过程，直接接收异步处理结果，避免包装器把早读异常变成未处理拒绝。
  let legacy;
  box.Utils.addChromeRuntimeOnMessageListener = (names, handler) => {
    assert.ok(names.includes("checkEnabledAfterURLChange"));
    assert.ok(names.includes("runInTopFrame"));
    legacy = handler;
    return () => {};
  };
  // 在同一虚拟机内构造消息，确保原型与真实协议的普通对象校验一致。
  const initialization = vm.runInContext(`
    globalThis.window = globalThis;
    window.top = DomUtils.isTopFrame() ? window : {};
    windowHasFocus = document.hasFocus();
    normalMode = { setPassKeys() {} };
    const protocol = BrowserToolboxMessageProtocol;
    const calls = BrowserToolboxCommandInvocation;
    globalThis.change = () => ({
      ...protocol.create("browserToolbox.settingsChanged"),
      handler: "checkEnabledAfterURLChange", topUrlChanged: true, silenceLogging: true,
    });
    globalThis.makeMessages = (documentId = "doc-1", runtimeEpoch = 1) => {
      const identity = { documentId, runtimeEpoch };
      const invocation = calls.createV2("scrollDown", {}, { type: "keyboard" }, {}, 1, { identity });
      return [
        protocol.create("browserToolbox.executePageCommand", {
          invocation: calls.createInvocation("scrollDown"),
        }),
        protocol.envelope("command", "execute", { invocation }, identity),
        protocol.envelope("lifecycle", "relay", {
          message: { handler: "showMessage", message: "合成通知" },
        }, identity),
      ];
    };
    initializePreDomReady();
  `, box);
  await setImmediate();
  assert.deepEqual(reads, [start]);
  assert.equal(box.Utils._browserInfoLoaded, false);
  assert.equal(typeof legacy, "function");
  assert.equal(listeners.size, 1);
  const [page] = listeners;
  function send(message, from = sender) {
    const replies = [];
    const held = page(message, from, (reply) => replies.push(reply));
    return { held, replies };
  }
  async function release() {
    first.resolve(response);
    await initialization;
    // 让本轮所有微任务结束，包含可能在首次握手 finally 之后安排的复核。
    await setImmediate();
  }
  async function finish() {
    await release();
    assert.equal(host.state, "active");
    assert.equal(box.Utils.isFirefox(), firefox);
  }
  return {
    box, host, location, reads, settings, applied, commands, notices, resets, sender, send, finish,
    finishExpired: release,
    change: (from = sender) => legacy(box.change(), from),
    maintenance: (handler) => legacy({ handler, silenceLogging: true }, sender),
    top: () => legacy({
      handler: "runInTopFrame", sourceFrameId: 0, registryEntry: { command: "scrollDown" },
      silenceLogging: true,
    }, sender),
  };
}

Deno.test("首次握手期间的可信通知合并为一次复核，读取并应用最新文档网址", async () => {
  const f = await fixture();
  f.location.href = "https://site.test/intermediate";
  const pending = [f.change()];
  f.location.href = next;
  pending.push(f.change());
  assert.deepEqual(f.reads, [start]);
  await Promise.all([f.finish(), ...pending]);
  assert.deepEqual(f.reads, [start, next]);
  assert.deepEqual(f.settings, [start, next]);
  assert.equal(f.applied.at(-1), next);
});

Deno.test("子框架自身网址未变时，可信顶层变更仍须在首次握手后复核一次", async () => {
  const f = await fixture(false, 4);
  const pending = f.change();
  await Promise.all([f.finish(), pending]);
  assert.deepEqual(f.reads, [start, start]);
  assert.deepEqual(f.settings, [start, start]);
  assert.deepEqual(f.resets, []);
});

Deno.test("初始通知的扩展、文档或后台地址不符时不能触发复核", async () => {
  const f = await fixture();
  const pending = [
    { ...f.sender, id: "other" },
    { ...f.sender, documentId: "other" },
    { ...f.sender, url: f.box.chrome.runtime.getURL("pages/action.html") },
  ].map((from) => f.change(from));
  await Promise.all([f.finish(), ...pending]);
  assert.deepEqual(f.reads, [start]);
  assert.deepEqual(f.settings, [start]);
});

for (const flag of ["suspended", "disposed"]) {
  Deno.test("首次握手返回前文档失效，丢弃待复核通知：" + flag, async () => {
    const f = await fixture();
    const pending = f.change();
    f.host[flag] = true;
    // 失效的宿主不应进入正常激活路径。
    await Promise.all([f.finishExpired(), pending]);
    assert.deepEqual(f.reads, [start]);
    assert.deepEqual(f.settings, [start]);
    assert.deepEqual(f.applied, []);
    assert.equal(f.box.Utils._browserInfoLoaded, false);
  });
}

for (const firefox of [false, true]) {
  const name = firefox ? "Firefox" : "Chromium";
  Deno.test(name + " 未认证时拒绝页面命令、顶层命令和中继，认证后不重放", async () => {
    const f = await fixture(firefox);
    const early = f.box.makeMessages();
    const receipts = Array.from(early, (message) => f.send(message));
    const top = f.top();
    await setImmediate();
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.notices, []);
    await f.finish();
    await top;
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.notices, []);
    assert.ok(receipts.every(({ replies }) => replies.every((reply) => !reply?.ok)));
    assert.deepEqual(f.reads, [start]);

    const fresh = f.box.makeMessages();
    const delivered = Array.from(fresh, (message) => f.send(message));
    await f.top();
    await setImmediate();
    assert.deepEqual(f.commands, [
      fresh[0].invocation.requestId, fresh[1].payload.invocation.requestId, "top",
    ]);
    assert.deepEqual(f.notices, ["合成通知"]);
    for (const { replies } of delivered) {
      assert.equal(replies.length, 1);
      assert.equal(replies[0].ok, true);
    }
  });

  Deno.test(name + " 已知后台可复核，过期中继与错误扩展不能触发业务", async () => {
    const f = await fixture(firefox);
    await f.finish();
    for (const messages of [f.box.makeMessages("other"), f.box.makeMessages("doc-1", 0)]) {
      messages[2].payload.message = f.box.change();
      const { held, replies } = f.send(messages[2]);
      assert.equal(held, false);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].code, "STALE_RUNTIME");
    }
    const invalid = [{ ...f.sender, id: "other" }];
    if (!firefox) {
      invalid.push({ ...f.sender, documentId: "other" }, {
        ...f.sender, url: f.box.chrome.runtime.getURL("_generated_background_page.html"),
      });
    }
    for (const from of invalid) {
      for (const message of f.box.makeMessages()) assert.equal(f.send(message, from).held, false);
    }
    await setImmediate();
    assert.deepEqual(f.reads, [start]);
    await f.change();
    await setImmediate();
    assert.deepEqual(f.reads, [start, start]);
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.notices, []);
  });
}

// 首次握手已在夹具内挂起。后续读取沿用原计数，按发起时的地址给出独立的规则回包。
function observeRechecks(f, ruleFor) {
  const bridge = f.box.BrowserToolboxFrameRuntimeBridgeInstance;
  const read = bridge.initializeFrame.bind(bridge);
  bridge.initializeFrame = async () => {
    const rule = ruleFor(f.location.href);
    return { ...await read(), ...await rule };
  };
  const passKeys = [];
  vm.runInContext("normalMode", f.box).setPassKeys = (keys) => passKeys.push(keys);
  return passKeys;
}

Deno.test("首次激活尚未完成时导航到停用站点，复核须应用最新排除规则", async () => {
  const f = await fixture();
  observeRechecks(f, (url) => ({ isEnabledForUrl: url !== next }));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const activate = f.host.activate.bind(f.host);
  f.host.activate = async (engine) => {
    entered.resolve();
    await release.promise;
    return activate(engine);
  };
  const ready = f.finish();
  await Promise.race([entered.promise, ready]);
  // 已取得浏览器信息，宿主仍在激活。命令不能抢先执行，也不能跟随导航一起重放。
  const top = f.top();
  const receipts = Array.from(f.box.makeMessages(), (message) => f.send(message));
  f.location.href = next;
  const pending = f.change();
  assert.deepEqual(f.reads, [start]);
  release.resolve();
  await Promise.all([ready, pending, top]);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.notices, []);
  assert.ok(receipts.every(({ replies }) => replies.every((reply) => !reply?.ok)));
  assert.deepEqual(f.reads, [start, next]);
  assert.deepEqual(f.settings, [start, next]);
  assert.equal(f.applied.at(-1), next);
  assert.equal((await f.box.getBrowserToolboxHelpContext()).vimiumExcluded, true);
  assert.equal(vm.runInContext("isEnabledForUrl", f.box), false);
});

Deno.test("Firefox 子框架复核期间顶层再次导航，迟到的放行键不能覆盖末次规则", async () => {
  const f = await fixture(true, 4);
  const entered = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const replies = [delayed.promise, { passKeys: "k" }];
  const passKeys = observeRechecks(f, () => {
    entered.resolve();
    return replies.shift();
  });
  const ready = Promise.all([f.change(), f.finish()]);
  await Promise.race([entered.promise, ready]);
  assert.deepEqual(f.reads, [start, start]);
  const second = f.change();
  delayed.resolve({ passKeys: "j" });
  await Promise.all([ready, second]);
  await setImmediate();
  assert.deepEqual(f.reads, [start, start, start]);
  assert.deepEqual(f.settings, [start, start, start]);
  assert.deepEqual(f.resets, []);
  assert.equal(passKeys.includes("j"), false);
  assert.equal(passKeys.at(-1), "k");
});

Deno.test("Firefox 首次握手期间拒绝其他扩展、普通扩展页和带标签来源的导航通知", async () => {
  const f = await fixture(true);
  const pending = [
    { ...f.sender, id: "other" },
    { ...f.sender, url: f.box.chrome.runtime.getURL("pages/action.html") },
    { ...f.sender, tab: { id: 1 } },
  ].map((from) => f.change(from));
  await Promise.all([f.finish(), ...pending]);
  assert.deepEqual(f.reads, [start]);
  assert.deepEqual(f.settings, [start]);
});

Deno.test("首次握手返回前扩展已卸载，宿主尚未销毁也不能激活或补读", async () => {
  const f = await fixture();
  const pending = f.change();
  delete f.box.chrome.runtime.id;
  await Promise.all([f.finishExpired(), pending]);
  assert.deepEqual(f.reads, [start]);
  assert.deepEqual(f.settings, [start]);
  assert.deepEqual(f.applied, []);
  assert.equal(f.host.runtimeEpoch, 0);
  assert.equal(f.box.Utils._browserInfoLoaded, false);
});

Deno.test("早导航命中工具箱键盘停用规则，首次激活前就须关闭键盘", async () => {
  const f = await fixture();
  const provider = f.box.BrowserToolboxSettingsProviderInstance;
  const load = provider.load.bind(provider);
  provider.load = async () => {
    const snapshot = await load();
    return { ...snapshot, effective: { effectiveModules: { keyboard: snapshot.url !== next } } };
  };
  // 宿主激活时会安装模式。记录安装入口的开关，避免只查最终状态而漏掉一次短暂启用。
  const enabledAtActivation = [];
  const activate = f.host.activate.bind(f.host);
  f.host.activate = (engine) => {
    enabledAtActivation.push(vm.runInContext("isEnabledForUrl", f.box));
    return activate(engine);
  };
  f.location.href = next;
  await Promise.all([f.change(), f.finish()]);
  assert.deepEqual(f.settings, [start, next]);
  assert.equal(f.applied.at(-1), next);
  assert.equal((await f.box.getBrowserToolboxHelpContext()).vimiumExcluded, false);
  assert.deepEqual(enabledAtActivation, [false]);
});

Deno.test("焦点缓存尚未建立，子框架自身的早导航仅在有焦点时触发复核", async () => {
  for (const focused of [true, false]) {
    const f = await fixture(false, 4);
    f.box.document.hasFocus = () => focused;
    // 后台给子框架自身的通知没有顶层变更标记，也不附带设置消息。
    vm.runInContext(`
      windowHasFocus = null;
      globalThis.change = () => ({ handler: "checkEnabledAfterURLChange", silenceLogging: true });
    `, f.box);
    f.location.href = next;
    await Promise.all([f.change(), f.finish()]);
    const expected = focused ? [start, next] : [start];
    assert.deepEqual(f.reads, expected);
    assert.deepEqual(f.settings, expected);
  }
});

// 正常启动后只控制下一次握手的交付顺序。每例用独立上下文，命令在真实分派边界截收。
const keySources = new Map();
for (const path of [
  "background_scripts/all_commands.js", "background_scripts/commands.js",
  "lib/handler_stack.js", "content_scripts/mode.js", "lib/keyboard_utils.js",
  "lib/browser_toolbox/protocol/command_definitions.js", "lib/browser_toolbox/runtime/runtime_plan.js",
  "lib/browser_toolbox/runtime/runtime_host.js", "lib/browser_toolbox/runtime/compat_runtime.js",
  "content_scripts/mode_key_handler.js", "content_scripts/mode_normal.js",
  "content_scripts/mode_insert.js", "content_scripts/browser_toolbox/compat/input_runtime.js",
]) {
  keySources.set(path, await Deno.readTextFile(new URL("../../../" + path, import.meta.url)));
}

async function keyboardFixture(planName, frameId = 0) {
  const f = await fixture(false, frameId, true);
  const { box, host } = f;
  const listeners = new Set(), values = {}, sent = [];
  const unused = new Proxy({}, { get: () => () => assert.fail("不应直接执行页面动作") });
  Object.assign(box, {
    navigator: {}, Settings: { get: () => false }, FindModeHistory: { init() {} },
    LinkHints: unused, Marks: unused, Vomnibar: unused,
  });
  box.DomUtils.makeXPath = () => "";
  box.DomUtils.isFocusable = () => false;
  box.Scroller.init = box.HUD.hide = () => {};
  box.chrome.storage.onChanged = {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
  };
  box.chrome.storage.session = {
    get(key, callback) {
      const result = { [key]: values[key] };
      callback?.(result);
      return Promise.resolve(result);
    },
    set(items) {
      Object.assign(values, items);
      if (items.normalModeKeyStateMapping) {
        const change = { normalModeKeyStateMapping: { newValue: items.normalModeKeyStateMapping } };
        for (const listener of listeners) listener(change, "session");
      }
      return Promise.resolve();
    },
  };
  const loadModule = (name) =>
    new vm.SourceTextModule(keySources.get("background_scripts/" + name), { context: box });
  const module = loadModule("commands.js");
  await module.link((path) => {
    assert.equal(path, "./all_commands.js");
    return loadModule("all_commands.js");
  });
  await module.evaluate();
  const map = (action) =>
    module.namespace.Commands.loadKeyMappings("map zf LinkHints.activateMode action=" + action);
  await map("focus");
  for (const [filename, source] of keySources) {
    if (!filename.startsWith("background_scripts/") && filename !== "content_scripts/mode.js") {
      vm.runInContext(source, box, { filename });
    }
  }
  const bridge = box.BrowserToolboxFrameRuntimeBridgeInstance;
  bridge.session = { passKeys: "" };
  host.context.frameId = frameId;
  host.plan = box.BrowserToolboxRuntimePlans[planName];
  const activate = host.activate.bind(host);
  host.activate = async (engine) => {
    await activate(engine);
    box.installModes(host.plan, values);
  };
  box.BrowserToolboxPageCommandExecutorInstance.invoke = (invocation) => {
    assert.equal(invocation.protocolVersion, 2);
    assert.equal(invocation.source.type, "keyboard");
    assert.equal(invocation.identity.runtimeEpoch, host.runtimeEpoch);
    const { commandName, options, count, countProvided } = invocation;
    sent.push([commandName, options.action, count, countProvided]);
    return Promise.resolve({ ok: true });
  };
  await f.finish();
  const mode = vm.runInContext("normalMode", box);
  const input = planName === "COMPAT_PLAN" ? box : box.BrowserToolboxInputRuntime;
  assert.equal(mode.constructor, input.NormalMode);
  assert.equal(mode.keyMapping.f.command, "LinkHints.activateMode");
  assert.equal(mode.keyMapping.f.options.action, undefined);
  assert.equal(mode.keyMapping.z.f.command, "LinkHints.activateMode");
  assert.equal(mode.keyMapping.z.f.options.action, "focus");
  function state(pending, count = 0) {
    const current = vm.runInContext("normalMode", box);
    assert.ok(current.modeIsActive);
    assert.equal(current.sequence?.pending ?? !current.isInResetState(), pending);
    assert.equal(current.sequence?.prefix ?? current.countPrefix, count);
  }
  state(false);
  const read = bridge.initializeFrame.bind(bridge);
  // 浏览器存储只提供合成值。由真实提供者发布版本，经前端订阅、宿主和引擎应用。
  box.structuredClone = structuredClone;
  let enabled = true;
  const provider = new box.BrowserToolboxCompatRuntime.SettingsProvider({
    legacy: { defaultOptions: {}, onLoaded() {}, addEventListener() {} },
    runtimeSettings: {
      ensureLoaded: (url) => ({ url, effectiveModules: { keyboard: enabled } }),
      addEventListener() {},
    },
    url: () => f.location.href,
  });
  const load = provider.load.bind(provider);
  let settingsReady = load();
  await settingsReady;
  provider.load = () => {
    f.settings.push(f.location.href);
    settingsReady = load();
    return settingsReady;
  };
  async function publish(value) {
    await settingsReady;
    enabled = value;
    await load();
  }
  const hidden = [];
  box.HUD.hide = (...args) => hidden.push(args);
  box.BrowserToolboxInitialRuntimeContext = { claim: () => ({ provider, bridge }) };
  box.BrowserToolboxRuntimeHostInstance = null;
  const { RuntimeHost } = box.BrowserToolboxRuntime;
  box.BrowserToolboxRuntime = {
    ...box.BrowserToolboxRuntime,
    RuntimeHost: function (options) {
      return Object.assign(host, options);
    },
  };
  assert.equal(box.createCompatRuntimeHost(), host);
  const apply = host.setEffectiveSettings.bind(host);
  host.setEffectiveSettings = async (snapshot, reason) => {
    await RuntimeHost.prototype.setEffectiveSettings.call(host, snapshot, reason);
    if (reason === "frame-handshake") await apply(snapshot.effective);
  };
  function makeEngine() {
    const engine = host.engineFactory(host.plan);
    engine.scroll = { track() {}, destroy() {} };
    return engine;
  }
  host.engine = makeEngine();
  const local = () => host.onLifecycle("hashchange", { isTrusted: true });
  // 后台导航消息在发起复核后就返回。另等这一笔握手，不能把收件当成应用完成。
  function hold({ url, keyboard = true, hash = false, ...rule } = {}) {
    const gate = Promise.withResolvers();
    const received = Promise.withResolvers();
    const before = f.reads.length;
    const applied = f.applied.length;
    enabled = keyboard;
    bridge.initializeFrame = async () => {
      const reading = read();
      const first = f.reads.length === before + 1;
      const response = await reading;
      const result = first ? { ...response, ...rule } : response;
      // 桥接层先更新会话，闸门只控制这笔已成功回包向前端的交付。
      bridge.session = result;
      if (first) {
        received.resolve();
        await gate.promise;
      }
      return result;
    };
    if (url) f.location.href = url;
    const request = hash ? local() : url ? f.change() : box.checkIfEnabledForUrl();
    const pending = vm.runInContext("frameInitialization.ready", box);
    assert.equal(f.reads.length, before + 1);
    const finish = async (reads = 1) => {
      gate.resolve();
      await Promise.all([request, pending]);
      assert.equal(host.state, "active");
      assert.equal(f.reads.length, before + reads);
      assert.equal(f.settings.length, before + reads);
      assert.equal(f.applied.length, applied + 1);
      assert.equal(f.applied.at(-1), f.location.href);
    };
    finish.received = received.promise;
    return finish;
  }
  const key = (key, repeat = false) => {
    const decision = host.engine.handleKeyEvent({ type: "keydown", key, repeat });
    if (!decision.preventDefault) {
      assert.equal(decision.stopPropagation, false);
      assert.equal(decision.consumeKeyup, false);
    }
    return decision.preventDefault;
  };
  const refresh = (options) => hold(options)();
  return { box, key, map, hold, refresh, sent, state, local, f, publish, hidden, makeEngine };
}

const focus = ["LinkHints.activateMode", "focus", 1, false];
const ordinary = ["LinkHints.activateMode", undefined, 1, false];
for (const [label, plan] of [["默认兼容", "COMPAT_PLAN"], ["独立输入", "UI_CANARY_PLAN"]]) {
  Deno.test(label + " 清除锚点后新输入的 z 不被同值握手截断", async () => {
    const { key, hold, refresh, sent, state } = await keyboardFixture(plan);
    await refresh({ url: start + "#nested" });
    const finish = hold({ url: start });
    assert.ok(key("z"));
    state(true);
    assert.deepEqual(sent, []);
    await finish();
    state(true);
    assert.deepEqual(sent, []);
    assert.ok(key("f"));
    state(false);
    assert.deepEqual(sent, [focus]);
  });

  Deno.test(label + " 同页重复复核保留次数和组合键，单次派发后不残留", async () => {
    const { key, refresh, sent, state } = await keyboardFixture(plan);
    key("2");
    state(true, 2);
    await refresh();
    state(true, 2);
    key("z");
    await refresh();
    state(true, 2);
    key("f");
    state(false);
    key("f", true);
    assert.deepEqual(sent, [["LinkHints.activateMode", "focus", 2, true], ordinary]);
  });

  Deno.test(label + " 导航前已有的次数和前缀不能跨地址，即使放行键相同", async () => {
    const { key, hold, sent, state } = await keyboardFixture(plan);
    key("3");
    key("z");
    state(true, 3);
    const finish = hold({ url: next });
    state(false);
    await finish();
    state(false);
    key("f");
    key("z");
    key("f");
    assert.deepEqual(sent, [ordinary, focus]);
  });

  Deno.test(label + " 只保留导航后开始的新键序列，不接续此前的次数", async () => {
    const { key, hold, sent, state } = await keyboardFixture(plan);
    key("3");
    const finish = hold({ url: next });
    state(false);
    key("z");
    state(true);
    await finish();
    key("f");
    assert.deepEqual(sent, [focus]);
  });

  Deno.test(label + " 放行键更新撤销旧前缀，同值复核仍保留新组合键", async () => {
    const { key, refresh, sent, state } = await keyboardFixture(plan);
    key("z");
    await refresh({ passKeys: "f" });
    state(false);
    assert.equal(key("f"), false);
    assert.deepEqual(sent, []);
    key("z");
    await refresh({ passKeys: "f" });
    assert.ok(key("f"));
    assert.deepEqual(sent, [focus]);
  });

  Deno.test(label + " 停用再开启不能接续原键序列", async () => {
    const { box, key, refresh, sent, state } = await keyboardFixture(plan);
    for (const off of [{ isEnabledForUrl: false }, { keyboard: false }]) {
      key("2");
      key("z");
      await refresh(off);
      assert.equal(vm.runInContext("isEnabledForUrl", box), false);
      state(false);
      assert.equal(key("f"), false);
      assert.deepEqual(sent, []);
      await refresh();
      assert.equal(vm.runInContext("isEnabledForUrl", box), true);
      key("f");
      key("z");
      key("f");
      assert.deepEqual(sent.splice(0), [ordinary, focus]);
    }
  });

  Deno.test(label + " 映射更改和退出都不能被迟到的同值握手撤回", async () => {
    const { box, key, map, hold, sent, state } = await keyboardFixture(plan);
    key("z");
    const finish = hold();
    await map("hover");
    state(false);
    await finish();
    key("f");
    key("z");
    key("f");
    assert.deepEqual(sent, [ordinary, ["LinkHints.activateMode", "hover", 1, false]]);
    key("z");
    const late = hold();
    vm.runInContext("normalMode.exit()", box);
    await late();
    assert.equal(key("f"), false);
    assert.equal(sent.length, 2);
  });

  Deno.test(label + " 本地变址与后台同址双通知只丢旧串，过期放行键不生效", async () => {
    const { key, hold, sent, state, f } = await keyboardFixture(plan);
    const url = start + "#target";
    const finish = hold({ url, hash: true, passKeys: "f" });
    key("z");
    state(true);
    await f.change();
    state(true);
    assert.deepEqual(f.reads, [start, url]);
    await finish(2);
    assert.deepEqual(f.reads, [start, url, url]);
    assert.deepEqual(f.resets, [url]);
    state(true);
    assert.ok(key("f"));
    assert.ok(key("f"));
    assert.deepEqual(sent, [focus, ordinary]);
  });

  Deno.test(label + " 后台先报变址，随后同址的本地通知不能截断新前缀", async () => {
    const { key, hold, sent, state, local, f } = await keyboardFixture(plan);
    const url = start + "#target";
    const finish = hold({ url });
    key("z");
    local();
    state(true);
    await finish();
    assert.deepEqual(f.resets, [url]);
    key("f");
    assert.deepEqual(sent, [focus]);
  });

  Deno.test(label + " 在途再次变址立即丢弃中间地址的次数和前缀，读取末址", async () => {
    const { key, hold, sent, state, f } = await keyboardFixture(plan);
    const url = start + "#target";
    const finish = hold({ url, hash: true, passKeys: "f" });
    key("3");
    key("z");
    state(true, 3);
    f.location.href = next;
    const notice = f.change();
    state(false);
    assert.deepEqual(f.reads, [start, url]);
    await Promise.all([notice, finish(2)]);
    assert.deepEqual(f.reads, [start, url, next]);
    assert.deepEqual(f.resets, [url, next]);
    state(false);
    assert.ok(key("f"));
    assert.deepEqual(sent, [ordinary]);
  });

  Deno.test(label + " 子帧地址未变也服从顶层变化，立即断串并应用新规则", async () => {
    const { key, hold, sent, state, f } = await keyboardFixture(plan, 4);
    key("3");
    key("z");
    state(true, 3);
    const finish = hold({ url: start, passKeys: "f" });
    state(false);
    key("z");
    await finish();
    state(false);
    assert.deepEqual(f.reads, [start, start]);
    assert.deepEqual(f.resets, []);
    assert.equal(key("f"), false);
    assert.deepEqual(sent, []);
    key("z");
    key("f");
    assert.deepEqual(sent, [focus]);
  });

  Deno.test(label + " 独立设置订阅停用即清串和隐藏提示，恢复不续接旧命令", async () => {
    const { key, publish, hidden, sent, state, f } = await keyboardFixture(plan);
    key("3");
    key("z");
    state(true, 3);
    await publish(false);
    state(false);
    assert.deepEqual(hidden, [[true, false]]);
    assert.equal(key("f"), false);
    await publish(true);
    state(false);
    assert.deepEqual(f.reads, [start]);
    assert.ok(key("f"));
    key("z");
    key("f");
    assert.deepEqual(sent, [ordinary, focus]);
  });

  Deno.test(label + " 后台握手未回时订阅已停用，迟到设置不能重新启用键盘", async () => {
    const { key, hold, publish, sent, state } = await keyboardFixture(plan);
    const finish = hold();
    await publish(false);
    await finish();
    assert.equal(key("z"), false);
    assert.equal(key("f"), false);
    state(false);
    assert.deepEqual(sent, []);
    await publish(true);
    key("f");
    assert.deepEqual(sent, [ordinary]);
  });

  Deno.test(label + " 在途停用后订阅恢复，旧串失效且新串不被迟到的停用快照覆盖", async () => {
    const { key, hold, publish, sent, state } = await keyboardFixture(plan);
    key("3");
    key("z");
    const finish = hold({ keyboard: false });
    await publish(true);
    state(false);
    assert.ok(key("f"));
    assert.deepEqual(sent, [ordinary]);
    assert.ok(key("z"));
    await finish();
    state(true);
    key("f");
    assert.deepEqual(sent, [ordinary, focus]);
  });

  Deno.test(label + " 维护换代后旧回包不能覆盖新引擎的规则、次数或按键", async () => {
    const { box, key, hold, sent, state, f, makeEngine } = await keyboardFixture(plan);
    const { host } = f;
    const bridge = box.BrowserToolboxFrameRuntimeBridgeInstance;
    bridge.invalidateSession = () => {
      bridge.session = null;
    };
    host.getDiagnostics = () => ({ initializationState: host.state });
    host.deactivate = () => {
      vm.runInContext("for (const mode of [...Mode.modes].reverse()) mode.exit()", box);
      host.engine = null;
      host.state = "disabled";
    };
    host.prepare = makeEngine;
    const old = host.engine;
    key("3");
    key("z");
    const late = hold({ passKeys: "f" });
    await late.received;
    assert.equal(bridge.session.passKeys, "f");
    await f.maintenance("browserToolbox.pauseRuntime");
    assert.equal(host.state, "disabled");
    await f.maintenance("browserToolbox.restoreCompatibleRuntime");
    assert.equal(host.state, "active");
    assert.notEqual(host.engine, old);
    assert.equal(host.runtimeEpoch, 2);
    state(false);
    key("2");
    key("z");
    await late(2);
    assert.equal(bridge.session.passKeys, "");
    state(true, 2);
    key("f");
    key("f");
    assert.deepEqual(sent, [["LinkHints.activateMode", "focus", 2, true], ordinary]);
  });
}
