// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";

const extension = "/fixture/shared/extension-copy";
const profile = "/fixture/browser-toolbox-quick-tools-profile-current";
const browserPath = "/devtools/browser/01234567-89ab-4cde-8f01-23456789abcd";
const pending = new Promise(() => {});

// 每个用例只替换本测试模块的系统边界，直接调用正式启动器。旧连接和加载副本归调用方所有。
async function launch(fault, {
  kill,
  status,
  remove,
  inspectRoot,
  clock,
  limits = [],
  warnings = 0,
  port = 17891,
  directory = profile,
  reads = [],
  controller,
  interrupt = "SIGTERM",
} = {}) {
  const endpoint = `ws://127.0.0.1:${port}${browserPath}`;
  const listeners = new Map();
  let registrations = 0;
  let interrupts = 0;
  const paths = [];
  const terminate = () => {
    if (controller) controller.abort();
    else {
      assert.equal(listeners.size, 2);
      listeners.get(interrupt)();
    }
  };
  const late = Promise.withResolvers();
  const env = {
    BROWSER_TOOLBOX_E2E_HEADLESS: "true",
    BROWSER_TOOLBOX_E2E_EXTENSION_PATH: extension,
    BROWSER_TOOLBOX_E2E_BROWSER_URL: "http://127.0.0.1:17890",
    PUPPETEER_EXECUTABLE_PATH: "/fixture/cft",
  };
  const failure = new Error("注入故障：" + fault);
  const events = [];
  const messages = [];
  const record = (step) => {
    events.push(step);
    if (fault === step) throw failure;
  };
  const child = {
    kill(signal) {
      record(signal);
      kill?.(signal);
    },
    get status() {
      record("等待退出");
      return status?.() ?? Promise.resolve({ success: true });
    },
  };
  const browser = {
    close: () => record("关闭浏览器"),
    disconnect: () => record("断开连接"),
  };
  const connector = {
    connect(options) {
      events.push("连接");
      assert.deepEqual(options, { browserWSEndpoint: endpoint });
      if (fault === "连接超时") return late.promise;
      if (fault === "迟到连接") {
        queueMicrotask(terminate);
        return late.promise;
      }
      return fault === "连接" ? Promise.reject(failure) : Promise.resolve(browser);
    },
  };
  const mocks = {
    listen() {
      record("分配端口");
      throw new Error("禁止监听");
    },
    addSignalListener(name, callback) {
      if (name === "SIGINT") interrupts++;
      else {
        assert.equal(name, "SIGTERM");
        registrations++;
      }
      assert(!listeners.has(name));
      listeners.set(name, callback);
    },
    removeSignalListener(name, callback) {
      assert.equal(listeners.get(name), callback);
      assert(listeners.delete(name));
    },
    exit(code) {
      events.push(["退出", code]);
      throw new Error("禁止退出测试进程");
    },
    readTextFile(path, { signal }) {
      record("等待就绪");
      if (controller) assert.equal(signal, controller.signal);
      const index = paths.length;
      paths.push(path);
      if (fault === "探测超时") return pending;
      if (fault === "终止") {
        // 模拟 Deno 在取消读取时以同一个原因拒绝，不向进程发送信号。
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          queueMicrotask(terminate);
        });
      }
      const value = reads[index] ?? (fault === "非法文件" ? reads[0] : `${port}\n${browserPath}`);
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    },
    makeTempDir({ prefix }) {
      record("创建目录");
      assert.equal(prefix, "browser-toolbox-quick-tools-profile-");
      return Promise.resolve(directory);
    },
    Command: class {
      constructor(file, { args }) {
        record("构造命令");
        assert.equal(file, env.PUPPETEER_EXECUTABLE_PATH);
        assert.deepEqual(args.filter((arg) => arg.startsWith("--remote-debugging-port")), [
          "--remote-debugging-port=0",
        ]);
        assert(args.includes("--headless=new"));
        assert(args.includes("--window-size=1440,1100"));
        assert(args.includes("--user-data-dir=" + directory));
        assert(args.includes("--load-extension=" + extension));
        assert(args.includes("--disable-extensions-except=" + extension));
      }
      spawn() {
        record("启动进程");
        return child;
      }
    },
    remove(path, options) {
      events.push(["删除", path, options]);
      return remove?.() ?? Promise.resolve();
    },
  };
  if (inspectRoot) Object.assign(mocks, { stat: inspectRoot, lstat: inspectRoot });
  const original = Object.fromEntries(Object.keys(mocks).map((key) => [key, Deno[key]]));
  const { get } = Deno.env;
  const { fetch, setTimeout } = globalThis;
  const { warn } = console;
  try {
    Deno.env.get = (key) => env[key];
    const { startBrowser } = await import("../../scripts/e2e_quick_tools.js");
    console.warn = (...args) => messages.push(args.join(" "));
    Object.assign(Deno, mocks);
    globalThis.fetch = () => {
      record("禁止网络探测");
      throw new Error("禁止网络探测");
    };
    // 仅让模拟中的超时在下一个事件循环触发，成功路径仍须在超时前完成。
    globalThis.setTimeout = (callback, delay) => {
      limits.push(delay);
      return setTimeout(callback, 0);
    };
    clock?.install();
    const started = startBrowser(17890, ["--window-size=1440,1100"], connector, controller?.signal);
    if (fault === "探测超时" || fault === "探测超时前暂缺") {
      await assert.rejects(started, /快捷工具 E2E 等待条件超时/);
    } else if (fault === "连接超时") {
      await assert.rejects(started, /快捷工具 E2E 等待连接超时/);
      events.push("拒绝移交");
      late.resolve(browser);
      await late.promise;
    } else if (fault === "非法文件" || fault === "终止" || fault === "迟到连接") {
      await assert.rejects(started, (error) => {
        assert(error instanceof Error);
        assert.notEqual(error.name, "AssertionError");
        assert.doesNotMatch(error.message, /fixture|127\.0\.0\.1|私密标记|devtools\/browser|01234567-89ab/i);
        if (fault === "非法文件") assert.match(error.message, /调试端口无效|等待条件超时/);
        else {
          assert.equal(error.name, "AbortError");
          assert.doesNotMatch(error.message, /超时/);
          if (controller) assert.equal(error, controller.signal.reason);
        }
        return true;
      });
      if (fault === "迟到连接") {
        // 启动已拒绝、资源已回收，此时连接才成功，只能断开一次。
        events.push("拒绝移交");
        late.resolve(browser);
        await late.promise;
      }
    } else if (fault) {
      await assert.rejects(started, (error) => error === failure);
    } else {
      const result = await started;
      assert.equal(result.process, child);
      assert.equal(result.browser, browser);
      assert.equal(result.userDataDir, directory);
    }
    assert.equal(registrations, controller || Deno.build.os === "windows" ? 0 : 1);
    assert.equal(interrupts, registrations);
    assert.equal(listeners.size, 0);
    assert(!events.includes("分配端口"));
    assert(paths.every((path) => path.replaceAll("\\", "/") === directory + "/DevToolsActivePort"));
    assert.doesNotMatch(messages.join(" "), /01234567-89ab|1789[012]/);
    assert.equal(messages.length, warnings);
    assert.doesNotMatch(messages.join(" "), /fixture|127\.0\.0\.1|注入故障|清理失败/);
    assert.doesNotMatch(messages.join(" "), /私密标记|Default|Cookies|profile-current/);
    return events;
  } finally {
    clock?.restore();
    Object.assign(Deno, original);
    Deno.env.get = get;
    Object.assign(globalThis, { fetch, setTimeout });
    console.warn = warn;
  }
}

const allocated = ["创建目录"];
const spawned = [...allocated, "构造命令", "启动进程"];
const connected = [...spawned, "等待就绪", "连接"];
const removed = ["删除", profile, { recursive: true }];
const stop = ["SIGTERM", "等待退出"];

Deno.test("不预占端口，临时目录创建失败时没有可回收的进程和目录", async () => {
  assert.deepEqual(await launch("创建目录"), allocated);
});

Deno.test("端口文件读取失败时不重试，回收本次进程和目录并保留原错", async () => {
  assert.deepEqual(await launch("等待就绪"), [...spawned, "等待就绪", ...stop, removed]);
});

Deno.test("命令构造或启动被拒时只回收新建目录", async () => {
  assert.deepEqual(await launch("构造命令"), [...allocated, "构造命令", removed]);
  assert.deepEqual(await launch("启动进程"), [...spawned, removed]);
});

Deno.test("CDP 就绪探测超时后先结束本次进程，再移除目录", async () => {
  const clock = cleanupClock();
  const events = await launch("探测超时", { clock });
  assert.deepEqual(events, [...spawned, "等待就绪", ...stop, removed]);
  assert.equal(clock.elapsed(), 10000);
});

Deno.test("就绪文件暂缺、空白和写入未完时只轮询文件，完整后连接一次", async () => {
  const clock = cleanupClock();
  const reads = [
    new Deno.errors.NotFound("私密标记"),
    "",
    "  \n ",
    "17891",
    "17891\n" + browserPath.slice(0, -1),
    "17891\r\n" + browserPath + "\r\n",
  ];
  const events = await launch(undefined, { reads, clock });
  assert.deepEqual(events, [...spawned, ...reads.map(() => "等待就绪"), "连接"]);
  assert.equal(clock.elapsed(), 250);
});

Deno.test("就绪文件迟到后读取挂起仍共用原十秒预算", async () => {
  const clock = cleanupClock();
  const reads = [new Deno.errors.NotFound("私密标记"), pending];
  const events = await launch("探测超时前暂缺", { clock, reads });
  assert.deepEqual(events, [...spawned, "等待就绪", "等待就绪", ...stop, removed]);
  assert.equal(clock.elapsed(), 10000);
});

Deno.test("文件迟到后连接挂起仍限十秒，回收资源并断开迟到的连接", async () => {
  const clock = cleanupClock();
  const reads = [new Deno.errors.NotFound("尚未就绪"), ""];
  const events = await launch("连接超时", { clock, reads });
  assert.deepEqual(events, [
    ...spawned, "等待就绪", "等待就绪", "等待就绪", "连接", ...stop, removed,
    "拒绝移交", "断开连接",
  ]);
  assert.equal(clock.elapsed(), 10000);
});

Deno.test({
  name: "启动时模拟中断只清理当前启动器的资源，不接手其他进程",
  ignore: Deno.build.os === "windows",
  async fn() {
    const events = await launch("迟到连接", { clock: cleanupClock(), interrupt: "SIGINT" });
    assert.deepEqual(events, [...connected, ...stop, removed, "拒绝移交", "断开连接"]);
  },
});

for (const [label, content] of [
  ["占用夹具端口", "17890\n" + browserPath],
  ["零端口", "0\n" + browserPath],
  ["端口越界", "65536\n" + browserPath],
  ["端口包含非数字", "17891x\n" + browserPath],
  ["端口含符号", "+17891\n" + browserPath],
  ["完整地址", "17891\nws://私密标记.invalid" + browserPath],
  ["非本地路径", "17891\n//私密标记.invalid" + browserPath],
  ["路径穿越", "17891\n/../私密标记" + browserPath],
  ["非十六进制", "17891\n" + browserPath.slice(0, -1) + "g"],
  ["分组错误", "17891\n" + browserPath.replace("7-8", "-78")],
  ["附带查询", "17891\n" + browserPath + "?私密标记"],
  ["多余行", "17891\n" + browserPath + "\n私密标记"],
]) {
  Deno.test("拒绝非法就绪文件：" + label, async () => {
    const clock = cleanupClock();
    const events = await launch("非法文件", { clock, reads: [content] });
    const attempts = events.filter((step) => step === "等待就绪").length;
    assert(attempts > 0 && clock.elapsed() <= 10000);
    assert.deepEqual(events, [...spawned, ...Array(attempts).fill("等待就绪"), ...stop, removed]);
  });
}

Deno.test({
  name: "启动期模拟终止打断挂起读取，等待进程退出及目录清理后才拒绝移交",
  ignore: Deno.build.os === "windows",
  async fn() {
    const clock = cleanupClock();
    const events = await launch("终止", {
      clock,
      status: () => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 20)),
      remove: () => new Promise((resolve) => setTimeout(resolve, 30)),
    });
    assert.deepEqual(events, [...spawned, "等待就绪", ...stop, removed]);
    assert.equal(clock.elapsed(), 50);
  },
});

for (const external of [false, true]) {
  Deno.test({
    name: (external ? "外部取消" : "模拟 SIGTERM") + "先回收再拒绝移交，迟到连接只断开一次",
    ignore: !external && Deno.build.os === "windows",
    async fn() {
      const clock = cleanupClock();
      const events = await launch("迟到连接", {
        controller: external ? new AbortController() : undefined,
        clock,
        status: () => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 20)),
        remove: () => new Promise((resolve) => setTimeout(resolve, 30)),
      });
      assert.deepEqual(events, [...connected, ...stop, removed, "拒绝移交", "断开连接"]);
      assert.equal(clock.elapsed(), 50);
    },
  });
}

Deno.test("外部信号已取消时不创建目录、不接管信号监听", async () => {
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await launch("终止", { controller }), []);
});

Deno.test("CDP 连接失败不重连，不清理旧连接或共享加载副本", async () => {
  const earlier = await launch(undefined, { port: 17892, directory: profile + "-earlier" });
  assert.deepEqual(await launch("连接"), [...connected, ...stop, removed]);
  assert.deepEqual(earlier, connected);
});

Deno.test("退出确认与删除均挂起时，强制终止后仍有界返回原始连接错误", async () => {
  const limits = [];
  const events = await launch("连接", {
    status: () => pending,
    remove: () => pending,
    limits,
    warnings: 2,
  });
  assert.deepEqual(events, [...connected, ...stop, "SIGKILL", "等待退出", removed]);
  assert.deepEqual(limits.slice(-3), [2000, 2000, 2000]);
});

Deno.test("退出确认和删除异步拒绝时仍尝试回收并保留连接错误对象", async () => {
  const reject = () => Promise.reject(new Error("清理失败"));
  const events = await launch("连接", { status: reject, remove: reject, warnings: 2 });
  assert.deepEqual(events, [...connected, ...stop, "SIGKILL", "等待退出", removed]);
});

Deno.test("进程已退出和目录清理报错均不覆盖启动错误", async () => {
  const fail = () => {
    throw new Error("清理失败");
  };
  assert.deepEqual(await launch("连接", { kill: fail, remove: fail, warnings: 1 }), [
    ...connected,
    ...stop,
    removed,
  ]);
});

Deno.test("启动成功只移交本次会话，不提前断开、终止或删除", async () => {
  assert.deepEqual(await launch(), connected);
});

// 按到期顺序推进虚拟时间，每次只触发一个定时器，让异步删除先完成或取消超时。
function cleanupClock() {
  const { setTimeout, clearTimeout } = globalThis;
  const { now } = Date;
  const ownNow = Object.getOwnPropertyDescriptor(performance, "now");
  const timers = new Map();
  let elapsed = 0;
  let next = 0;
  let tick;
  function advance() {
    tick = undefined;
    const first = [...timers.values()].sort((a, b) => a.at - b.at)[0];
    if (!first) return;
    timers.delete(first.id);
    elapsed = first.at;
    first.callback();
    if (timers.size && tick === undefined) tick = setTimeout(advance, 0);
  }
  return {
    install() {
      Date.now = () => elapsed;
      Object.defineProperty(performance, "now", { configurable: true, value: () => elapsed });
      globalThis.setTimeout = (callback, delay = 0) => {
        const id = ++next;
        timers.set(id, { id, callback, at: elapsed + delay });
        if (tick === undefined) tick = setTimeout(advance, 0);
        return id;
      };
      globalThis.clearTimeout = (id) => timers.delete(id);
    },
    restore() {
      if (tick !== undefined) clearTimeout(tick);
      Object.assign(globalThis, { setTimeout, clearTimeout });
      Date.now = now;
      if (ownNow) Object.defineProperty(performance, "now", ownNow);
      else Reflect.deleteProperty(performance, "now");
    },
    elapsed: () => elapsed,
  };
}

function notEmpty() {
  const ErrorType = Deno.errors.NotEmpty ?? Deno.errors.DirectoryNotEmpty ?? Error;
  const error = new ErrorType("Directory not empty (os error 39): " + profile + "/私密标记");
  if (!error.code) Object.defineProperty(error, "code", { value: "ENOTEMPTY" });
  return error;
}

async function cleanupFailure(remove, warnings, rootMissing = false) {
  const clock = cleanupClock();
  const checks = [];
  let attempts = 0;
  const events = await launch("连接", {
    clock,
    warnings,
    remove() {
      // 防止错误实现无限重试，超出保护次数也会在启动器外断言失败。
      if (++attempts > 100) return Promise.reject(new Error("清理失败"));
      return remove(attempts);
    },
    inspectRoot(path) {
      checks.push([path, attempts]);
      if (rootMissing) return Promise.reject(new Deno.errors.NotFound(profile));
      return Promise.resolve({ isDirectory: true, isSymlink: false });
    },
  });
  assert(attempts > 0 && attempts <= 100);
  assert.deepEqual(events, [...connected, ...stop, ...Array(attempts).fill(removed)]);
  assert(checks.every(([path]) => path === profile));
  assert(clock.elapsed() <= 2000);
  return { attempts, checks, elapsed: clock.elapsed() };
}

Deno.test("目录瞬时非空后只重试本次目录，成功后不告警", async () => {
  const result = await cleanupFailure((attempt) =>
    attempt === 1 ? Promise.reject(notEmpty()) : Promise.resolve(), 0);
  assert.equal(result.attempts, 2);
});

Deno.test("目录持续非空时有界重试，只告警一次并保留原错", async () => {
  const result = await cleanupFailure(() => Promise.reject(notEmpty()), 1);
  assert(result.attempts > 1);
});

Deno.test("首次删除已耗时后再次挂起，全部删除共用两秒预算", async () => {
  const result = await cleanupFailure((attempt) => {
    if (attempt > 1) return pending;
    return new Promise((_, reject) => setTimeout(() => reject(notEmpty()), 500));
  }, 1);
  assert.equal(result.attempts, 2);
  assert.equal(result.elapsed, 2000);
});

Deno.test("权限不足时立即告警，不重试也不泄露目录或异常详情", async () => {
  const error = new Deno.errors.PermissionDenied(profile + "/私密标记");
  const result = await cleanupFailure(() => Promise.reject(error), 1);
  assert.equal(result.attempts, 1);
  assert.equal(result.elapsed, 0);
});

for (const missing of [true, false]) {
  const title = missing ? "确认根已不存在后静默结束" : "仅子项消失且根仍存在时不能静默成功";
  Deno.test(title, async () => {
    // 两种情况返回同一个子项错误，只有再次检查根才能区分。
    const error = new Deno.errors.NotFound(profile + "/Default/Cookies/私密标记");
    const result = await cleanupFailure(() => Promise.reject(error), missing ? 0 : 1, missing);
    assert(result.checks.some(([, attempt]) => attempt > 0));
    if (missing) assert.equal(result.attempts, 1);
  });
}

Deno.test("本机实际非空目录错误和设备占用都能在预算内收尾", async () => {
  const path = await Deno.makeTempDir({ prefix: "browser-toolbox-remove-test-" });
  let error;
  try {
    await Deno.writeTextFile(path + "/child", "sample", { createNew: true });
    // 不依赖各平台的错误名称，直接用运行时返回的“目录非空”异常测试分类。
    await Deno.remove(path).catch((cause) => error = cause);
    assert(error);
  } finally {
    await Deno.remove(path, { recursive: true });
  }
  for (const cause of [error, new Deno.errors.Busy("私密标记")]) {
    const result = await cleanupFailure((attempt) =>
      attempt === 1 ? Promise.reject(cause) : Promise.resolve(), 0);
    assert.equal(result.attempts, 2);
  }
});
