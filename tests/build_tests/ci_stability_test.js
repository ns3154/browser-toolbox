// SPDX-License-Identifier: GPL-3.0-or-later
// 只读真实专项的静态用例名，模拟进程输出及写入。此文件不加载 E2E 模块或启动任何子进程。
import assert from "node:assert/strict";
import { createHintDetail } from "./ci_preflight_test.js";
import { checkStability } from "../../scripts/ci/ci_preflight.js";
import {
  childOptions,
  collectBrowsers,
  finishChild,
  isolateSuites,
  reportPath,
  reserveReport,
  runStability,
} from "../../scripts/ci/ci_stability.js";

const ids = [
  "smart_selection",
  "smart_selection_lifecycle",
  "smart_selection_handoff",
  "tab_full_text_search",
  "tab_full_text_lifecycle",
  "hints_canary",
];
const scripts = ids.map((id) => `tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`);
const sources = scripts.map((script) =>
  Deno.readTextFileSync(new URL(`../../${script}`, import.meta.url))
);
const commit = "a".repeat(40);
const builds = {
  version: "152.0.7977.64",
  sha256: "b".repeat(64),
  dirty: true,
  executable: "/cft",
  launcher: "/isolated/cft",
  base: "/isolated/base",
  visual: "/isolated/visual",
  pages: "/isolated/pages",
};
const secret = "不应写入报告的合成值";
const finish = [
  "无头专项完成；另行验收。",
  `智能划词生命周期专项通过：Chrome/${builds.version}；未使用系统剪贴板。`,
  "S10/F11 划词与全文搜索交接专项通过。",
  "跨标签正文搜索主专项通过；所有数据均为本机合成数据。",
  "全文搜索生命周期专项通过 20 组",
];

function sample(job) {
  const index = scripts.indexOf(job.script);
  const source = sources[index];
  const result = {
    source,
    stdout: "",
    stderr: "",
    code: 0,
    timedOut: false,
    launches: [2, 5].includes(index) ? 2 : 1,
    forced: false,
  };
  if (!job.hints) {
    const lines = Array.from(
      source.matchAll(/await stage\("(.+?)",/g),
      ([, name]) => index === 4 ? `通过：${name}` : `通过 ${name}，耗时 17 毫秒`,
    );
    if (index < 2) {
      const setup = index
        ? ["设置视口", "激活来源页", "加载来源页"]
        : ["首次激活", "加载来源页", "设置视口", "激活来源页"];
      const viewport = {
        suite: index ? "智能划词授权与生命周期" : "智能划词",
        steps: [
          ...setup.map((name, i) => ({ name, elapsedMs: 2 + i })),
          ...["建立窗口会话", "查询外窗", ...(index ? ["恢复普通窗口"] : []), "调整外窗"]
            .map((name, i) => ({ name, elapsedMs: 12 + i })),
        ],
        before: {
          outerWidth: 800,
          outerHeight: 600,
          innerWidth: 1280,
          innerHeight: 900,
          elapsedMs: 12,
        },
        after: {
          outerWidth: 1440,
          outerHeight: 1100,
          innerWidth: 1280,
          innerHeight: 900,
          elapsedMs: 24,
        },
        status: "passed",
        polls: 2,
        elapsedMs: 25,
        extra: secret,
      };
      viewport.initial = { ...viewport.before, innerWidth: 800, innerHeight: 600, elapsedMs: 1 };
      viewport.firstMismatch = { ...viewport.before, elapsedMs: 17 };
      lines.unshift("划词无头窗口尺寸已复核 " + JSON.stringify(viewport));
    }
    result.stdout = [...lines, finish[index], secret].join("\n");
    return result;
  }
  result.hints = createHintDetail(source, builds.version, { 4: builds.visual, 9: builds.pages }, 9);
  for (const browser of result.hints.browsers) {
    Object.assign(browser, { profile: secret, browserWsEndpoint: secret });
  }
  return result;
}

async function simulate(change = () => {}, overrides = {}) {
  const calls = [], logs = new Map();
  let active = 0, maxActive = 0, cleanups = 0;
  const result = await runStability({
    commit,
    logDir: "stability.logs",
    prepare: () => builds,
    async invoke(job) {
      calls.push([job.round, job.script]);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await Promise.resolve();
        const output = sample(job);
        change(output, job, calls.length);
        return output;
      } finally {
        active--;
      }
    },
    cleanup() {
      cleanups++;
    },
    writeLog(log, data) {
      assert(!logs.has(log));
      logs.set(log, structuredClone(data));
    },
    ...overrides,
  });
  return { ...result, calls, maxActive, cleanups, logs };
}

Deno.test("只接受唯一绝对报告路径，轮数和重试次数不可配置", () => {
  const file = "/local/stability.json";
  assert.equal(reportPath(["--report", file]), file);
  for (
    const args of [
      [],
      ["--report"],
      ["--report", "rel.json"],
      ["--report", "/test.log"],
      ["--report", file, "--rounds", "1"],
      ["--report", file, "--retry"],
      ["--skip-e2e", file],
    ]
  ) {
    assert.throws(() => reportPath(args), /只接受/);
  }
});

Deno.test("已存在报告、同名日志、运行中的批次及并发写入均不可覆盖", async () => {
  const file = "/local/stability.json";
  const entries = new Map();
  const io = {
    mkdir(name, options) {
      if (entries.has(name) && !options.recursive) throw new Deno.errors.AlreadyExists();
      entries.set(name, "目录");
    },
    lstat(name) {
      if (!entries.has(name)) throw new Deno.errors.NotFound();
      return {};
    },
    writeTextFile(name, text, options) {
      assert.equal(options.createNew, true);
      if (entries.has(name)) throw new Deno.errors.AlreadyExists();
      entries.set(name, JSON.parse(text));
    },
  };
  const sink = await reserveReport(file, io);
  await assert.rejects(reserveReport(file, io), Deno.errors.AlreadyExists);
  const log = sink.logDir + "/01.log";
  const failure = { status: "failed" };
  sink.writeLog(log, failure);
  assert.throws(() => sink.writeLog(log, { status: "passed" }), Deno.errors.AlreadyExists);
  assert.deepEqual(entries.get("/local/" + log), failure);
  entries.set(file, failure);
  assert.throws(() => sink.finish({ status: "passed" }), Deno.errors.AlreadyExists);
  await assert.rejects(reserveReport(file, io), /报告已存在/);
  assert.equal(entries.get(file), failure);
});

Deno.test("每项清除外部会话、旧扩展、外部冻结路径和调试开关，提示只用本轮方案 4 与 9", () => {
  const inherited = {
    HOME: "/home",
    DENO_DIR: "/cache",
    BROWSER_TOOLBOX_HINTS_PLAN_VERSION: "5",
    BROWSER_TOOLBOX_E2E_BROWSER_URL: secret,
    BROWSER_TOOLBOX_E2E_EXTENSION_ID: secret,
    BROWSER_TOOLBOX_ALLOW_HEADED_TESTS: "true",
    BROWSER_TOOLBOX_HINTS_KEEP_OPEN: "true",
    BROWSER_TOOLBOX_CUA_LAUNCH_QUEUE: secret,
    BROWSER_TOOLBOX_E2E_EXTENSION_PATH: secret,
    BROWSER_TOOLBOX_SMART_SELECTION_EVIDENCE_DIR: secret,
    BROWSER_TOOLBOX_HINTS_COMPAT_PATH: secret,
    PUPPETEER_EXECUTABLE_PATH: secret,
    PUPPETEER_BROWSER_URL: secret,
  };
  for (const script of scripts) {
    const hints = script === scripts.at(-1);
    const options = childOptions({ script, hints }, builds, "/tmp/isolated", inherited);
    const { env, args } = options;
    assert.equal(options.clearEnv, true);
    assert.equal(args.at(-1), script);
    assert(args.includes("--frozen") && args.includes("--cached-only"));
    assert(args.includes("--allow-net=127.0.0.1,localhost,[::1]"));
    assert(!JSON.stringify(options).includes(secret));
    assert.equal(env.DENO_DIR, "/cache");
    assert.equal(env.BROWSER_TOOLBOX_E2E_HEADLESS, "true");
    assert.equal(env.BROWSER_TOOLBOX_E2E_BROWSER_URL, "");
    assert.equal(env.BROWSER_TOOLBOX_ALLOW_HEADED_TESTS, "false");
    assert.equal(env.BROWSER_TOOLBOX_E2E_EXTENSION_PATH, hints ? builds.pages : builds.base);
    assert.equal(env.BROWSER_TOOLBOX_HINTS_COMPAT_PATH, hints ? builds.visual : undefined);
    assert.equal(env.BROWSER_TOOLBOX_HINTS_PLAN_VERSION, hints ? "9" : undefined);
    assert.equal(env.BROWSER_TOOLBOX_HINTS_REPORT, hints ? "/tmp/isolated/hints.json" : undefined);
    assert.equal(env.BROWSER_TOOLBOX_HINTS_KEEP_OPEN, hints ? "false" : undefined);
  }
});

Deno.test("模拟成功时三轮严格串行，各项只执行一次，保留独立可追溯的完成证据", async () => {
  const { report, exitCode, calls, maxActive, cleanups, logs } = await simulate();
  assert.equal(report.status, "passed");
  assert.equal(exitCode, 0);
  assert.equal(report.commit, commit);
  assert.equal(report.rounds, 3);
  assert.equal(maxActive, 1);
  assert.equal(cleanups, 1);
  assert.deepEqual(calls, [1, 2, 3].flatMap((round) => scripts.map((script) => [round, script])));
  assert.equal(report.stages.length, 20);
  assert.equal(logs.size, report.stages.length);
  checkStability(report, { ...builds, browser: builds.version });
  assert(!JSON.stringify([report, ...logs.values()]).includes(secret));
  for (const stage of report.stages) {
    assert.equal(stage.status, "passed");
    assert.match(stage.log, /^stability\.logs\/\d\d\.log$/);
    assert.equal(logs.get(stage.log).name, stage.name);
    assert(Date.parse(report.startedAt) <= Date.parse(stage.startedAt));
    assert(Date.parse(stage.finishedAt) <= Date.parse(report.finishedAt));
    assert(stage.durationMs >= 0);
    if (!stage.script) continue;
    assert.equal(stage.exitCode, 0);
    const expected = [14, 5, 13, 19, 20, 37][scripts.indexOf(stage.script)];
    assert.equal(stage.evidence.passed, expected);
    assert.equal(logs.get(stage.log).checks.length, expected);
    if (stage.script === scripts.at(-1)) {
      assert(stage.evidence.focused && stage.evidence.equal && stage.evidence.plansVerified);
    }
  }
});

Deno.test("两层共用划词步骤、耗时与回读校验，错配或遗漏保留失败证据", async () => {
  const edits = [
    (trace) => delete trace.steps,
    (trace) => delete trace.steps[0].elapsedMs,
    (trace) => trace.steps[1].elapsedMs = 0,
    (trace) => trace.steps[0].name = secret,
    (trace) => trace.suite = secret,
    (trace) => trace.steps.push(trace.steps.at(-1)),
    (trace) => trace.steps.at(-1).elapsedMs = trace.after.elapsedMs + 1,
    (trace) => trace.steps.at(-1).elapsedMs = trace.before.elapsedMs - 1,
    (trace) => trace.firstMismatch.elapsedMs = trace.after.elapsedMs + 1,
    (trace) => delete trace.firstMismatch,
    (trace) => trace.polls = 1,
    (trace) => trace.before = { ...trace.after, elapsedMs: 12 },
    (trace) => trace.detachFailed = true,
    (trace) => trace.elapsedMs = trace.after.elapsedMs - 1,
    (trace) => trace.after.innerHeight = 899,
  ];
  const control = await simulate();
  const build = { ...builds, browser: builds.version };
  for (const edit of edits) {
    const copy = structuredClone(control.report);
    edit(copy.stages[1].evidence.viewport);
    assert.throws(() => checkStability(copy, build), /划词窗口/);
  }
  // 每轮用两种专项各承载一份不同的反例，后续轮次不得覆盖失败。
  for (let next = 0; next < edits.length;) {
    const start = next;
    const result = await simulate((output, job) => {
      if (!scripts.slice(0, 2).includes(job.script) || next === edits.length) return;
      output.stdout = output.stdout.replace(/划词无头窗口尺寸已复核 (.+)/, (_, text) => {
        const raw = JSON.parse(text);
        edits[next++](raw);
        return "划词无头窗口尺寸已复核 " + JSON.stringify(raw);
      });
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.calls.length, 18);
    assert.equal(result.report.stages.filter((s) => s.status === "failed").length, next - start);
    assert(!JSON.stringify([...result.logs.values()]).includes(secret));
  }
});

Deno.test("提示对照的顺序、分组和对应浏览器实测不可篡改", async () => {
  const { report, exitCode } = await simulate(({ hints }, _job, call) => {
    if (call === 6) hints.checks.reverse();
    if (call === 12) hints.checks[1].name = hints.checks[17].name;
    if (call === 18) hints.comparisons.canary.incognito = false;
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(report.stages.filter((s) => s.status === "failed").map((s) => s.round), [
    1,
    2,
    3,
  ]);
});

Deno.test("第一轮故意返回非零和 CDP 断开，保留原失败并跑完全部专项，第二轮通过也不抵消", async () => {
  const { report, exitCode, calls, logs, maxActive } = await simulate((result, _job, call) => {
    if (call !== 2) return;
    result.code = 23;
    result.stdout = "";
    result.stderr = [
      "Protocol error (Runtime.evaluate): Target closed",
      `at /${secret}/tests/e2e/core/e2e_smart_selection_lifecycle.js:512:7`,
      '无头窗口实际大小不足以容纳测试视口 {"outerWidth":800,"innerWidth":1280}',
    ].join("\n");
  });
  assert.equal(exitCode, 1);
  assert.equal(report.status, "failed");
  assert.equal(maxActive, 1);
  assert.equal(calls.length, 18);
  assert.equal(calls.filter(([round, script]) => round === 1 && script === scripts[1]).length, 1);
  const failures = report.stages.filter((stage) => stage.status === "failed");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].exitCode, 23);
  assert.equal(failures[0].evidence.passed, 0);
  const log = logs.get(failures[0].log);
  assert(log.diagnostics.disconnected);
  assert.deepEqual(log.diagnostics.locations, ["tests/e2e/core/e2e_smart_selection_lifecycle.js:512:7"]);
  assert.deepEqual(log.diagnostics.dimensions, [["outerWidth", 800], ["innerWidth", 1280]]);
  assert(!JSON.stringify(log).includes(secret));
  assert.equal(report.stages.at(-2).round, 3);
  assert.equal(report.stages.at(-2).status, "passed");
});

Deno.test("保留划词前后实测尺寸和耗时，缺失窗口证据或外窗过小必须失败", async () => {
  const { report, exitCode } = await simulate((output, _job, call) => {
    if (call === 2) output.stdout = output.stdout.replace('"outerWidth":1440', '"outerWidth":800');
    if (call === 7) output.stdout = output.stdout.slice(output.stdout.indexOf("\n") + 1);
  });
  assert.equal(exitCode, 1);
  const trace = report.stages[1].evidence.viewport;
  assert.equal(trace.before.outerWidth, 800);
  assert.equal(trace.after.outerWidth, 1440);
  assert.equal(trace.after.elapsedMs, 24);
  assert.equal(trace.polls, 2);
  assert.equal(trace.passed, true);
  assert.equal(report.stages[2].evidence.viewport.passed, false);
  assert.equal(report.stages[7].evidence.viewport, null);
  assert.deepEqual(report.stages.filter((s) => s.status === "failed").map((s) => s.round), [1, 2]);
});

Deno.test("首次合格不要求调整，重复窗口记录和缺业务耗时均不放行", async () => {
  const { report, exitCode } = await simulate((output, _job, call) => {
    if (call === 1) {
      output.stdout = output.stdout.replace(/划词无头窗口尺寸已复核 (.+)/, (_, text) => {
        const { suite, steps, initial, after, status } = JSON.parse(text);
        return "划词无头窗口尺寸已复核 " + JSON.stringify({
          suite,
          steps: steps.slice(0, 4),
          initial,
          before: after,
          polls: 0,
          elapsedMs: 24,
          status,
        });
      });
    }
    if (call === 2) output.stdout += "\n" + output.stdout.split("\n")[0];
    if (call === 3) output.stdout = output.stdout.replace(/^通过 (.+)，耗时 17 毫秒$/m, "通过：$1");
  });
  assert.equal(exitCode, 1);
  assert.equal(report.stages[1].evidence.viewport.passed, true);
  assert.deepEqual(report.stages.filter((s) => s.status === "failed"), report.stages.slice(2, 4));
});

Deno.test("提示对照报告缺失时只保留进度，不能凭控制台通过文字放行", async () => {
  const { report, exitCode, logs } = await simulate((output, _job, call) => {
    if (call !== 6) return;
    output.stdout = output.hints.checks.map((check) =>
      `${check.implementation}：${check.name} 通过`
    ).join("\n");
    output.hints = null;
  });
  assert.equal(exitCode, 1);
  const stage = report.stages[6];
  assert.equal(stage.status, "failed");
  assert.equal(stage.evidence.passed, 0);
  assert.deepEqual(logs.get(stage.log).progress, [
    { plan: 4, completed: 16 },
    { plan: 9, completed: 21 },
  ]);
});

Deno.test("返回零仍须校验用例、完成标记、超时、独立启动和真实对照，异常不阻断下一项", async () => {
  const { report, exitCode, calls, cleanups } = await simulate((output, _job, call) => {
    switch (call) {
      case 1:
        output.stdout = finish[0];
        break;
      case 2:
        output.stdout = output.stdout.replace(finish[1], "");
        break;
      case 3:
        output.launches = 1;
        break;
      case 4:
        output.timedOut = true;
        break;
      case 5:
        output.stdout = output.stdout.replace("20 组", "1 组");
        break;
      case 6:
        output.hints.checks = output.hints.checks.filter((entry) =>
          !entry.name.includes("悬停和聚焦")
        );
        break;
      case 7:
        throw new Error(secret);
      case 8:
        output.forced = true;
        break;
      case 9:
        output.code = 3;
        break;
      case 12:
        output.hints.browsers[0].initial[0].plan = 5;
        break;
      case 18:
        output.hints.comparisons.mismatches.push(secret);
        break;
    }
  });
  assert.equal(exitCode, 1);
  assert.equal(calls.length, 18);
  assert.equal(cleanups, 1);
  assert.equal(report.status, "failed");
  const failed = report.stages.filter((stage) => stage.status === "failed");
  assert.equal(failed.length, 11);
  assert.equal(failed[5].evidence.focused, false);
  assert.equal(failed[6].exitCode, null);
  assert.equal(failed[8].exitCode, 3);
  assert.equal(failed[9].evidence.plansVerified, false);
  assert.equal(failed[10].evidence.equal, false);
  assert(!JSON.stringify(report).includes(secret));
});

Deno.test("冻结构建缺失不得改用默认扩展，其他专项保持三轮，准备和清理异常均拦截", async () => {
  const incomplete = await simulate(undefined, {
    prepare: () => ({ ...builds, visual: undefined }),
  });
  assert.equal(incomplete.exitCode, 1);
  assert.equal(incomplete.calls.length, 15);
  assert(incomplete.calls.every(([, script]) => script !== scripts.at(-1)));
  const hints = incomplete.report.stages.filter((stage) => stage.script === scripts.at(-1));
  assert.equal(hints.length, 3);
  assert(hints.every((stage) => stage.status === "failed" && stage.exitCode === null));
  const blocked = await simulate(undefined, {
    prepare() {
      throw new Error(secret);
    },
  });
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.calls.length, 0);
  assert.equal(blocked.cleanups, 1);
  const cleanup = await simulate(undefined, {
    cleanup() {
      throw new Error(secret);
    },
  });
  assert.equal(cleanup.exitCode, 1);
  assert.equal(cleanup.report.stages.at(-1).status, "failed");
  const failedLog = await simulate(undefined, {
    writeLog() {
      throw new Error(secret);
    },
  });
  assert.equal(failedLog.exitCode, 1);
  assert.equal(failedLog.calls.length, 18);
  assert(failedLog.report.stages.every((stage) => stage.status === "failed"));
});

Deno.test("本次清理未确认时保留业务和清理证据，阻断后续各轮并安全收尾", async () => {
  for (const stop of [3, 6, 18]) {
    const cleanup = [];
    const { report, exitCode, calls, logs } = await simulate((output, _job, call) => {
      if (call === stop) Object.assign(output, { cleanupFailed: true, forced: true, code: 23 });
    }, { cleanup: (state) => cleanup.push(state) });
    assert.equal(exitCode, 1);
    assert.equal(report.status, "failed");
    assert.equal(report.stages.length, 20);
    assert.equal(logs.size, 20);
    assert.equal(calls.length, stop);
    assert.deepEqual(cleanup, [{ cleanupFailed: true }]);
    assert.equal(report.stages.at(-1).status, "failed");
    assert.match(report.stages.at(-1).error, /保留.*隔离目录/);
    const first = report.stages[stop];
    assert.equal(first.status, "failed");
    assert.equal(first.exitCode, 23);
    assert.equal(first.evidence.passed, stop === 3 ? 13 : 37);
    assert.equal(first.evidence.launches, 2);
    assert(first.evidence.cleanupFailed && first.evidence.forced);
    assert.deepEqual(logs.get(first.log).evidence, first.evidence);
    for (const stage of report.stages.slice(stop + 1, -1)) {
      assert.equal(stage.status, "skipped");
      assert.equal(stage.exitCode, null);
      assert.deepEqual(stage.evidence, { passed: 0, launches: 0 });
      assert(stage.reason.includes("未运行") && stage.reason.includes(first.name));
      assert.deepEqual(logs.get(stage.log), stage);
    }
    assert.throws(() => checkStability(report, { ...builds, browser: builds.version }));
    assert(!JSON.stringify([report, ...logs.values()]).includes(secret));
  }
});

Deno.test("业务解析和日志写入同时出错也不能丢失进程隔离状态", async () => {
  const { report, calls, cleanups } = await simulate((output) => {
    output.cleanupFailed = true;
    output.source = null;
  }, {
    writeLog() {
      throw new Error(secret);
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(cleanups, 1);
  assert.equal(report.stages[1].evidence.cleanupFailed, true);
  assert.match(report.stages[1].error, /清理.*日志/);
  assert(report.stages.slice(2, -1).every((stage) => stage.status === "skipped"));
  assert(!JSON.stringify(report).includes(secret));
});

Deno.test("异常收尾只移除先前确认已退出的专项目录，正常收尾移除独占根目录", async () => {
  for (const [blocked, removeFailed] of [[false, false], [true, false], [true, true]]) {
    const created = [], removed = [];
    const isolation = isolateSuites(() => builds, (job, _builds, directory) => {
      assert.equal(directory, created.at(-1));
      const output = sample(job);
      output.cleanupFailed = blocked && created.length === 4;
      return output;
    }, {
      makeTempDir({ dir, prefix }) {
        const directory = `${dir}/${prefix}${created.length}`;
        created.push(directory);
        return directory;
      },
      remove(directory, options) {
        assert.deepEqual(options, { recursive: true });
        removed.push(directory);
        if (removeFailed && removed.length === 1) throw new Error(secret);
      },
    });
    const { report, exitCode } = await simulate(undefined, isolation);
    assert.equal(created.length, blocked ? 4 : 19);
    assert(created.slice(1).every((dir) => dir.startsWith(created[0] + "/test-")));
    assert.deepEqual(removed, blocked ? created.slice(1, 3) : [created[0]]);
    assert.equal(exitCode, blocked ? 1 : 0);
    if (removeFailed) assert.match(report.stages.at(-1).error, /未能清理全部/);
    assert(!JSON.stringify(report).includes(secret));
    assert(!JSON.stringify(report).includes(created[0]));
  }
});

Deno.test("超时、强制回收或管道异常但已确认退出时，仍串行执行全部三轮", async () => {
  const cleanup = [];
  const { report, exitCode, calls, maxActive } = await simulate((output, _job, call) => {
    if (call === 1) output.timedOut = true;
    if (call === 2) output.forced = true;
    if (call === 3) output.outputFailed = true;
  }, { cleanup: (state) => cleanup.push(state) });
  assert.equal(calls.length, 18);
  assert.equal(maxActive, 1);
  assert.equal(exitCode, 1);
  assert.deepEqual(cleanup, [{ cleanupFailed: false }]);
  assert.deepEqual(report.stages.filter((s) => s.status === "failed"), report.stages.slice(1, 4));
  assert.equal(report.stages[3].evidence.outputFailed, true);
  assert(report.stages.slice(1, -1).every((s) => s.evidence.cleanupFailed === false));
});

const directory = "/tmp/isolated/test-one";
const owned = `CFT --headless=new --user-data-dir=${directory}/browser-toolbox-quick-tools-1`;
const other = owned.replace("test-one", "test-two");
const encode = (text) => new TextEncoder().encode(text);

// 每项只提供登记表和指定 PID 的查询结果，不读取本机进程。
async function collectSample(lines, commands) {
  const inspected = [], signals = [], waits = [];
  const result = await collectBrowsers(directory, {
    readTextFile(file) {
      assert.equal(file, directory + "/launches");
      return lines;
    },
    inspect(pid) {
      inspected.push(pid);
      const command = commands[pid].shift();
      if (command instanceof Error) throw command;
      const success = typeof command === "string";
      return {
        code: success ? 0 : 1,
        success,
        stdout: encode(success ? command : ""),
        stderr: encode(command === null || success ? "" : secret),
      };
    },
    kill: (pid, signal) => signals.push([pid, signal]),
    wait: (ms) => waits.push(ms),
  });
  return { result, inspected, signals, waits };
}

Deno.test("只向登记且仍属本阶段的进程发信号，PID 复用和伪装目录不干预", async () => {
  const { result, inspected, signals, waits } = await collectSample("23\n24\n25\n26\n27\n", {
    22: [owned],
    23: [other],
    24: [owned.replace("--user-data-dir", "--other=--user-data-dir")],
    25: [owned + "/../../foreign"],
    26: [owned, other],
    27: [owned, owned, null],
  });
  assert.deepEqual(inspected, ["23", "24", "25", "26", "26", "27", "27", "27"]);
  assert.deepEqual(signals, [[26, "SIGTERM"], [27, "SIGTERM"], [27, "SIGKILL"]]);
  assert.deepEqual(waits, [1000, 1000, 1000]);
  assert.deepEqual(result, { launches: 5, forced: true, cleanupFailed: false });
});

Deno.test("登记损坏、查询失败或强杀后仍在时阻断启动，同时继续核实其余登记", async () => {
  for (const invalid of ["1", "-20", "4294967319", "破损"]) {
    const { result, inspected } = await collectSample(invalid, {});
    assert.deepEqual(inspected, []);
    assert(result.cleanupFailed);
  }
  for (const states of [[new Error(secret)], [false], [""], [owned, owned, owned]]) {
    const { result, signals } = await collectSample("23\n24\n", { 23: states, 24: [owned, null] });
    assert.deepEqual(signals.at(-1), [24, "SIGTERM"]);
    assert.deepEqual(result, { launches: 2, forced: true, cleanupFailed: true });
  }
  assert.deepEqual((await collectSample("", {})).result, {
    launches: 0,
    forced: false,
    cleanupFailed: false,
  });
});

function pipe(text, cancel) {
  return new ReadableStream({
    start(controller) {
      const bytes = encode(text);
      controller.enqueue(bytes.slice(0, 1));
      controller.enqueue(bytes.slice(1));
      if (!cancel) controller.close();
    },
    cancel,
  });
}

Deno.test("直接子进程退出后立即清理，后代占用管道时停止读取并保留已收证据", async () => {
  const events = [];
  const output = await finishChild({
    status: Promise.resolve({ code: 23 }),
    stdout: pipe("部分进度", () => events.push("停止读取")),
    stderr: pipe("诊断"),
  }, () => {
    events.push("核实进程");
    return { cleanupFailed: false };
  }, (task, ms) => ms === 600000 ? task : undefined);
  assert.deepEqual(events, ["核实进程", "停止读取"]);
  assert.equal(output.code, 23);
  assert.equal(output.stdout, "部分进度");
  assert.equal(output.stderr, "诊断");
  assert(output.outputFailed && !output.timedOut && !output.cleanupFailed);
});

Deno.test("600 秒到期仅强杀原句柄，未确认退出时登记核对成功也不可继续", async () => {
  for (const exited of [true, false]) {
    const signals = [], waits = [], events = [];
    const status = Promise.withResolvers();
    const output = await finishChild({
      status: status.promise,
      stdout: pipe("进度"),
      stderr: pipe("诊断"),
      kill(signal) {
        signals.push(signal);
        if (exited) status.resolve({ code: 137 });
      },
      unref: () => events.push("解除等待"),
    }, () => {
      events.push("核实进程");
      return { cleanupFailed: false };
    }, (task, ms) => {
      waits.push(ms);
      if (ms === 600000 || (waits.length === 2 && !exited)) return;
      return task;
    });
    assert.deepEqual(signals, ["SIGKILL"]);
    assert.deepEqual(waits, [600000, 1000, 1000]);
    assert.deepEqual(events, exited ? ["核实进程"] : ["解除等待", "核实进程"]);
    assert.equal(output.code, exited ? 137 : null);
    assert.equal(output.timedOut, true);
    assert.equal(output.cleanupFailed, !exited);
  }
});

Deno.test("输出流与登记读取均异常时仍保留退出码及另一路输出", async () => {
  const output = await finishChild({
    status: Promise.resolve({ code: 3 }),
    stdout: pipe("现有证据"),
    stderr: new ReadableStream({ start: (controller) => controller.error(new Error(secret)) }),
  }, () => {
    throw new Error(secret);
  });
  assert.equal(output.code, 3);
  assert.equal(output.stdout, "现有证据");
  assert(output.outputFailed && output.cleanupFailed);
  assert(!JSON.stringify(output).includes(secret));
});
