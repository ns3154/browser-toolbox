// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { confirmSelectionViewport } from "../e2e/helpers/selection_viewport.js";

const box = (outerWidth, outerHeight, innerWidth = 1280, innerHeight = 900) => ({
  outerWidth,
  outerHeight,
  innerWidth,
  innerHeight,
});
const small = box(800, 600);
const fits = box(1280, 900);

// 页面读数独立于 CDP 回执，防止把请求的尺寸当成浏览器实际尺寸。
function fixture(samples, fault, windowState = "normal") {
  const calls = [], writes = [];
  const record = (name) => {
    calls.push(name);
    if (name === fault) throw new Error("不应写入日志的连接详情");
  };
  const page = {
    evaluate() {
      record("读取");
      const sample = samples.shift();
      if (!sample) throw new Error("页面不可读");
      return typeof sample === "function" ? sample() : sample;
    },
    createCDPSession() {
      record("会话");
      return {
        send(command, params) {
          if (command === "Browser.getWindowForTarget") {
            record("查询");
            return { windowId: 73, bounds: { width: 1440, height: 1100, windowState } };
          }
          assert.equal(command, "Browser.setWindowBounds");
          assert.equal(params.windowId, 73);
          writes.push(params.bounds);
          record(params.bounds.windowState ? "恢复" : "调整");
        },
        detach() {
          record("断开");
        },
      };
    },
  };
  return { page, calls, writes };
}

// 在单测进程内隔离环境变量与日志，合成读数不能混入正式浏览器证据。
async function check({ page }, prepare, env = {}) {
  const get = Deno.env.get, log = console.log;
  const lines = [];
  try {
    Deno.env.get = (key) => env[key];
    console.log = (...args) => lines.push(args);
    const result = await confirmSelectionViewport(page, "单测", prepare);
    assert.deepEqual(lines, [["划词无头窗口尺寸已复核", JSON.stringify(result)]]);
    assert.equal(result.status, "passed");
    return result;
  } finally {
    Deno.env.get = get;
    console.log = log;
  }
}

async function failure(run, prepare) {
  let result;
  await assert.rejects(check(run, prepare), (error) => {
    assert.match(error.message, /^划词无头窗口尺寸检查失败 /);
    assert.doesNotMatch(error.message, /不应写入日志|windowId/);
    result = JSON.parse(error.message.slice(error.message.indexOf("{")));
    return true;
  });
  assert.equal(result.status, "failed");
  return result;
}

Deno.test("外窗恰好容纳视口也打印页面读数与阶段时间，不发窗口命令", async () => {
  const run = fixture([box(800, 600, 800, 600), fits]);
  const result = await check(run, async (step) => {
    await step("设置视口", () => {});
    await step("加载来源页", () => "不应写入日志的页面地址");
  });
  assert.deepEqual(run.calls, ["读取", "读取"]);
  assert.equal(result.initial.innerWidth, 800);
  assert.deepEqual(result.before, { ...fits, elapsedMs: result.before.elapsedMs });
  assert.deepEqual(result.steps.map(({ name }) => name), ["设置视口", "加载来源页"]);
  const times = [result.initial, ...result.steps, result.before, result].map((item) =>
    item.elapsedMs
  );
  assert(times.every((ms, i) => Number.isFinite(ms) && ms >= (times[i - 1] ?? 0)));
  assert.doesNotMatch(JSON.stringify(result), /不应写入日志/);
});

Deno.test("宽度或高度不足时只请求一次调整，保留更大的一边，按页面读回值判定", async () => {
  for (
    const [before, width, height] of [
      [small, 1440, 1100],
      [box(1279, 1300), 1440, 1300],
      [box(1600, 899), 1600, 1100],
    ]
  ) {
    const run = fixture([before, fits]);
    const result = await check(run);
    assert.deepEqual(run.calls, ["读取", "会话", "查询", "调整", "读取", "断开"]);
    assert.deepEqual(run.writes, [{ width, height }]);
    assert.equal(result.after.outerWidth, 1280);
    assert.equal(result.after.outerHeight, 900);
  }
});

Deno.test("非普通窗口先恢复，页面延迟更新时只补读尺寸", async () => {
  const run = fixture([small, small, fits], null, "maximized");
  const result = await check(run);
  assert.deepEqual(run.writes, [{ windowState: "normal" }, { width: 1440, height: 1100 }]);
  assert.equal(result.polls, 2);
  assert.equal(result.firstMismatch.outerWidth, 800);
  assert.equal(result.after.outerWidth, 1280);
});

Deno.test("即使 CDP 认为尺寸已足够，视口宽高不精确或外窗仍小均在期限后失败", async () => {
  const previous = Object.getOwnPropertyDescriptor(performance, "now");
  let now = 0;
  try {
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    for (const actual of [box(1500, 1100, 1279, 900), box(1500, 1100, 1280, 901), small]) {
      const run = fixture([actual, () => {
        now += 5001;
        return actual;
      }]);
      const result = await failure(run);
      assert.equal(result.failedStep, "回读页面尺寸");
      assert.equal(result.polls, 1);
      assert.deepEqual(result.after, { ...actual, elapsedMs: 5001 });
      assert.equal(run.calls.at(-1), "断开");
    }
  } finally {
    if (previous) Object.defineProperty(performance, "now", previous);
    else delete performance.now;
  }
});

Deno.test("建立会话、查询、恢复或调整失败时打印实际前后尺寸，补读合格仍失败", async () => {
  for (
    const [fault, phase] of [
      ["会话", "建立窗口会话"],
      ["查询", "查询外窗"],
      ["恢复", "恢复普通窗口"],
      ["调整", "调整外窗"],
    ]
  ) {
    const run = fixture([small, fits], fault, "maximized");
    const result = await failure(run);
    assert.equal(result.failedStep, phase);
    assert.equal(result.before.outerWidth, 800);
    assert.equal(result.onFailure.outerWidth, 1280);
    assert.equal(run.calls.filter((name) => name === fault).length, 1);
    assert.equal(run.calls.includes("断开"), fault !== "会话");
  }
});

Deno.test("切换来源页或回读失败时保留最后一次实测值，不伪造调整结果", async () => {
  const activation = await failure(fixture([small]), async (step) => {
    await step("激活来源页", () => {
      throw new Error("不应写入日志的切换详情");
    });
  });
  assert.equal(activation.failedStep, "激活来源页");
  assert.equal(activation.initial.outerWidth, 800);
  assert.equal(activation.onFailure, null);
  const read = await failure(fixture([small]));
  assert.equal(read.before.outerHeight, 600);
  assert.equal(read.after, undefined);
  assert.equal(read.onFailure, null);
  const cleanup = await failure(fixture([small, fits], "断开"));
  assert.equal(cleanup.failedStep, "断开窗口会话");
  assert.equal(cleanup.after.outerHeight, 900);
});

Deno.test("有头或外部会话在操作页面之前拒绝", async () => {
  for (
    const env of [
      { BROWSER_TOOLBOX_E2E_HEADLESS: "false" },
      { BROWSER_TOOLBOX_E2E_BROWSER_URL: "外部会话" },
    ]
  ) {
    const run = fixture([]);
    await assert.rejects(check(run, undefined, env), /只允许独立无头浏览器/);
    assert.deepEqual(run.calls, []);
  }
});
