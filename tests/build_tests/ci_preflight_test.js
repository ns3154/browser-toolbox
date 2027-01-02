// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  checkStability,
  checkVerify,
  headed,
  hintsChecks,
  requiredChecks,
  requiredReports,
  validateLinuxReport,
  validateLinuxTarget,
} from "../../scripts/ci/ci_preflight.js";
import { browserDigest } from "../../scripts/ci/ci_linux/prepare_seccomp.js";
import { isSourceFile } from "../../scripts/release/source_filter.js";
import { publicVerification } from "../../scripts/ci/ci_verification_report.js";
import { hintSnapshotMismatches } from "../e2e/helpers/hints_snapshot_comparison.js";
import { createRuntimeSamples } from "../fixtures/ci_runtime_samples.js";

const base = "local-development/tracking/preflight";
const cli = "scripts/ci/ci_preflight.js";
const hook = "scripts/ci/ci-pre-push";
const browser = "152.0.7977.64";
const armBrowser = "153.0.8010.52";
const native = "native-arm64-153";
const standard = "ci-amd64-152";
const build = "b".repeat(64);
const now = () => new Date().toISOString();
const read = (file) => JSON.parse(Deno.readTextFileSync(file));

function json(file, data) {
  Deno.mkdirSync(dirname(file), { recursive: true });
  Deno.writeTextFileSync(file, JSON.stringify(data), { createNew: true });
}

function git(...args) {
  const res = new Deno.Command("git", { args }).outputSync();
  assert.equal(res.code, 0);
  return new TextDecoder().decode(res.stdout);
}

// Linux 的回收测试也会导入这一夹具。仅在直接测试本文件时注册预检用例。
function test(name, run) {
  if (Deno.mainModule === import.meta.url) Deno.test(name, run);
}

function hintCases(names, plan) {
  // 依照历史原始报告的独立组次序，冻结组缺少第 2、17～20 条。
  return [4, plan].flatMap((id) =>
    names.filter((_, i) => id !== 4 || ![1, 16, 17, 18, 19].includes(i))
      .map((name) => ({ plan: id, name, durationMs: 1 }))
  );
}

// 现场按 frameId 排名分码，写入快照时按路径排序。元素身份始终跟随页面。
function hintFrames(order) {
  return order.toSorted().map((path) => {
    const code = String(order.indexOf(path));
    return {
      path,
      local: [{ id: path }],
      query: "",
      activeHint: null,
      openMode: "curr-tab",
      markers: [{ id: path, code, caption: code, spans: [[code, "vimium-reset"]] }],
      domOrder: [code],
    };
  });
}

// 提示的三种页面可乱序到达。每组比较值与对应实测值必须是独立副本。
export function createHintDetail(source, version, paths, plan) {
  const names = Array.from(source.matchAll(/await check\(\s*"([^"\n]+)"/g), (m) => m[1]);
  const labels = ["冻结 Hints（方案4）", `独立 Hints（方案${plan}）`];
  const browsers = [4, plan].map((id, i) => {
    const order = ["/fixture", "/child", "/cross"];
    const initial = order.map((path) => ({ path, plan: id }));
    if (i) initial.reverse();
    const values = { frameFocus: true, incognito: true };
    const frameOrders = {};
    for (const [, name] of source.matchAll(/await snapshot\(\s*"([^"\n]+)"/g)) {
      frameOrders[name] = [...order];
      values[name] = hintFrames(order);
    }
    return {
      implementation: labels[i],
      version: "Chrome/" + version,
      headed: false,
      extensionPath: paths[id],
      initial,
      values,
      frameOrders,
    };
  });
  return {
    status: "passed",
    browsers,
    checks: hintCases(names, plan).map(({ plan: id, ...check }) => ({
      ...check,
      implementation: labels[id === 4 ? 0 : 1],
      status: "passed",
    })),
    comparisons: {
      equal: true,
      mismatches: [],
      compat: structuredClone(browsers[0].values),
      canary: structuredClone(browsers[1].values),
    },
  };
}

function readHintsSource() {
  return Deno.readTextFileSync(new URL("../e2e/canary/e2e_hints_canary.js", import.meta.url));
}

function checkHintSnapshot(change, expected) {
  const source = readHintsSource();
  const paths = { 4: "/frozen", 9: "/candidate" };
  const hints = createHintDetail(source, browser, paths, 9);
  const [frozen, candidate] = hints.browsers;
  change(candidate, frozen);
  // 两份候选数据同步变化，自报的 equal 和 mismatches 保持成功，确保真正复核了两侧。
  hints.comparisons.canary = structuredClone(candidate.values);
  assert.notDeepEqual(candidate.values.alphabet, frozen.values.alphabet);
  assert.deepEqual(hintSnapshotMismatches(hints), expected);
  const { valid, evidence } = hintsChecks({ hints, source }, browser, paths, 9);
  assert.equal(evidence.equal, expected.length === 0);
  assert.equal(valid, expected.length === 0);
}

function swapChildRanks(candidate) {
  candidate.frameOrders.alphabet = ["/fixture", "/cross", "/child"];
  candidate.values.alphabet = hintFrames(candidate.frameOrders.alphabet);
}

test("提示快照同序时拒绝候选实测和副本同时改写 query", () => {
  checkHintSnapshot((candidate) => {
    candidate.values.alphabet[0].query = "alpha";
  }, ["alphabet"]);
});

test("提示快照允许两个子页随本次排名交换提示码、显示文字、字符样式和显示顺序", () => {
  checkHintSnapshot(swapChildRanks, []);
});

test("提示快照异序时仍按路径核对状态，按排名核对提示码和显示顺序", () => {
  for (
    const change of [
      (frame) => frame.query = "alpha",
      (frame) => frame.activeHint = frame.markers[0].id,
      (frame) => frame.openMode = "new-tab",
      (frame) => frame.local[0].id = "/cross",
      (frame) => frame.markers[0].id = "/cross",
      (frame) => frame.markers[0].code = "9",
      (frame) => frame.markers[0].caption = "9",
      (frame) => frame.markers[0].spans[0][1] = "changed",
      (frame) => frame.domOrder[0] = "9",
    ]
  ) {
    checkHintSnapshot((candidate) => {
      swapChildRanks(candidate);
      change(candidate.values.alphabet[0]);
    }, ["alphabet"]);
  }
});

test("提示快照不接受缺页、重复、未知路径或主页面移位的排名", () => {
  for (
    const [left, right] of [
      [["/fixture", "/child"], ["/fixture", "/cross"]],
      [["/fixture", "/child", "/child"], ["/fixture", "/cross", "/cross"]],
      [["/fixture", "/child", "/other"], ["/fixture", "/cross", "/other"]],
      [["/child", "/cross", "/fixture"], ["/cross", "/child", "/fixture"]],
    ]
  ) {
    checkHintSnapshot((candidate, frozen) => {
      swapChildRanks(candidate);
      frozen.frameOrders.alphabet = left;
      candidate.frameOrders.alphabet = right;
      // 前三组排名都漏掉了候选侧的 /child，旧比较会跳过这里的错误提示码。
      if (!right.includes("/child")) candidate.values.alphabet[0].markers[0].code = "9";
    }, ["alphabet"]);
  }
});

// 夹具直接读取脚本里的登记名，模板字符串按实际两次故障注入和三种编辑器展开。
export function fixtureChecks(script, implementation) {
  const source = Deno.readTextFileSync(
    new URL(`../e2e/${script.endsWith("_canary") ? "canary" : "core"}/e2e_${script}.js`, import.meta.url),
  );
  return Array.from(source.matchAll(/\bcheck\(\s*["`]([^"`\n]+)/g), ([, name]) => name)
    .flatMap((name) => {
      if (name.startsWith("副作用$")) {
        return [
          "副作用前真实终止后台，结果未知且同 ID 不重放",
          "副作用后真实终止后台，结果未知且同 ID 不重放",
        ];
      }
      if (name.startsWith("主文档动态 $")) {
        return ["input", "textarea", "editable"].map((kind) => `主文档动态 ${kind} 插入及替换`);
      }
      return name;
    }).map((name) => ({ name, implementation, status: "passed", durationMs: 1 }));
}

// 正例按专项脚本实际采用的方案和两份独立构建生成。只读取用例名，不执行脚本。
export function createVerifyDetails(version, paths, startedAt) {
  const source = readHintsSource();
  const browser = "Chrome/" + version;
  const plans = [
    "",
    "command",
    "canary",
    "find",
    "visual",
    "hints",
    "vomnibar",
    "marks",
    "ui",
    "pages",
  ];
  return Object.fromEntries(requiredReports.map((file) => {
    const [layer, kind] = file.slice(7, -5).split("-");
    const plan = layer === "input" ? 2 : plans.indexOf(layer);
    const detail = { startedAt, status: "passed" };
    if (layer === "configuration") {
      const versions = ["1.3.0", "1.3.1", "1.3.2", "1.3.3", "1.3.3"].map((version) => ({
        version,
      }));
      return [file, {
        ...detail,
        browser,
        versions,
        checks: fixtureChecks("configuration_migration"),
      }];
    }
    if (kind === "command" || kind === "runtime") {
      return [file, {
        ...detail,
        browser,
        extensionPath: paths[plan],
        checks: fixtureChecks("command_runtime"),
      }];
    }
    const previous = kind === "canary"
      ? plan - 1
      : ({ dynamic: 1, input: 1, find: 2, visual: 3, hints: 4 })[kind];
    if (previous === 4) {
      return [file, { startedAt, ...createHintDetail(source, version, paths, plan) }];
    }
    const [script, left, right, count] = kind === "dynamic"
      ? ["dynamic_editors_canary", "方案1", "方案9", 6]
      : [
        null,
        ["input_canary", "兼容", "Canary", 8],
        ["find_canary", "旧 Find（方案2）", `独立 Find（方案${plan}）`, 9],
        ["visual_canary", "旧 Visual（方案3）", `独立 Visual（方案${plan}）`, 17],
      ][previous];
    const stress = previous === 3 && plan === 7;
    detail.checks = [
      ...fixtureChecks(script, left).filter((c) => stress || !c.name.includes("复制压力复验"))
        .slice(0, count + Number(stress)),
      ...fixtureChecks(script, right).filter((c) => !c.name.includes("复制压力复验")),
    ];
    detail.browsers = [previous, plan].map((id, i) => ({
      version: browser,
      extensionPath: paths[id],
      implementation: [left, right][i],
    }));
    if (kind !== "dynamic") detail.comparisons = { equal: true, mismatches: [] };
    return [file, detail];
  }));
}

// 这里只模拟子脚本写出的报告。模拟器不加载真实的 verify、稳定性或 Linux 入口。
function verification(report, dir, scenario, local, dirty = !!git("status", "--porcelain")) {
  const version = !local && scenario === "arm" ? armBrowser : browser;
  const allPassed = scenario === "all" || (!local && scenario === "linuxAll");
  const status = allPassed ? "passed" : "partial";
  const builds = {};
  const stages = requiredChecks.map((name) => ({
    name,
    status: "passed",
    durationMs: 1,
    ...(status === "partial" && headed.has(name) && {
      status: "skipped",
      reason: `按用户要求不启动有头专项：tests/e2e/canary/e2e_${headed.get(name)}_canary.js`,
    }),
  }));
  const artifacts = {
    commit: report.commit,
    workingTreeDirty: dirty,
    artifacts: [{ kind: "chrome-store", sha256: local ? build : "c".repeat(64) }],
  };
  const runtimeBaselineGroups = [];
  const plans = stages.filter((item) =>
    item.name.includes("运行时与冻结性能") || item.name === "运行时适配 E2E 与性能"
  );
  const folder = "browser-toolbox-runtime-abcd";
  let tick = Date.parse(report.startedAt);
  function save(name, value) {
    const ref = join(folder, name);
    value.browser = "Chrome/" + version;
    value.startedAt = new Date(++tick).toISOString();
    value.profile = "/tmp/test" + value.profile;
    value.extensionPath = join("/tmp/test", value.extensionPath);
    value.checks = fixtureChecks("runtime_host").filter((_, i) =>
      !value.baseline || (i !== 5 && i < 9)
    );
    json(join(dir, ref), value);
    return local ? join(dir, ref) : ref;
  }
  let firstProfile;
  for (const [i, group] of ["1-3", "4-6", "7-9"].entries()) {
    const { baselines } = createRuntimeSamples(3 * i + 1);
    const paths = baselines.map((sample, j) => save(`baseline-${group}-${j + 1}.json`, sample));
    firstProfile ??= baselines[0].profile;
    runtimeBaselineGroups.push({ group, paths, status: "passed" });
    Object.assign(stages.find((item) => item.name.includes(`（${group}）`)), { group, paths });
    for (let n = 3 * i + 1; n <= 3 * i + 3; n++) {
      const { candidate } = createRuntimeSamples(n);
      const p = candidate.performance;
      p.baselineComparison.paths = paths;
      if (n === 9) {
        if (scenario === "lostRaw") delete p.initializationObservedMs.rawSamples;
        if (scenario === "lostP95") p.memory.stableHeapBytes.p95 *= 2;
        if (scenario === "budget" || (!local && scenario === "linuxBudget")) {
          p.budget.relativeRegressionPercent = 26;
        }
        if (scenario === "overLimit") p.relativeComparisons[0].regressionPercent = 26;
        if (scenario === "metric") p.relativeComparisons[0].name = "其他";
        if (scenario === "mixed") p.baselineComparison.paths = [...paths].reverse();
        if (scenario === "reused") candidate.profile = firstProfile.slice("/tmp/test".length);
      }
      const runtimeReport = save(`plan-${n}-runtime.json`, candidate);
      builds[n] = candidate.extensionPath;
      Object.assign(plans[n - 1], { runtimeBaseline: { group, paths }, runtimeReport });
    }
  }
  for (
    const [file, detail] of Object.entries(createVerifyDetails(version, builds, report.startedAt))
  ) {
    if (scenario === "missingDetail" && file === "verify-pages-hints.json") continue;
    if (scenario === "detailFailure" && file === "verify-hints-input.json") {
      detail.checks[0].status = "failed";
    }
    json(join(dir, file), detail);
  }
  const skip = stages.find((item) => item.status === "skipped");
  if (scenario === "wrongSkip") {
    skip.reason = "按用户要求不启动有头专项：tests/e2e/canary/e2e_help_canary.js";
  }
  if (scenario === "missing") stages.splice(1, 1);
  if (scenario === "retry") stages[0].retries = 1;
  if (scenario === "old") report.startedAt = new Date(0).toISOString();
  if (scenario === "wrongCommit") report.commit = "0".repeat(40);
  return {
    ...report,
    status,
    stages,
    runtimeBaselineGroups,
    dirty,
    browser: { version: "Google Chrome for Testing " + version },
    artifacts,
  };
}

const suites = {
  smart_selection: "智能划词 E2E",
  smart_selection_lifecycle: "智能划词授权与生命周期 E2E",
  smart_selection_handoff: "智能划词与全文搜索交接 E2E",
  tab_full_text_search: "跨标签正文搜索 E2E",
  tab_full_text_lifecycle: "跨标签正文搜索生命周期 E2E",
  hints_canary: "方案 9 完整提示依赖组",
};

function stability(report, dir, scenario, dirty = !!git("status", "--porcelain")) {
  const stages = [];
  function add(name, extra, checks) {
    const log = `stability.logs/${String(stages.length + 1).padStart(2, "0")}.log`;
    const entry = {
      name,
      log,
      status: "passed",
      startedAt: now(),
      finishedAt: now(),
      durationMs: 0,
      ...extra,
    };
    json(join(dir, log), { ...entry, checks });
    stages.push(entry);
  }
  add("独立无头浏览器与隔离构建", {
    evidence: {
      browser,
      sha256: build,
      dirty,
      defaultPlan: 1,
      frozenPlan: 4,
      candidatePlan: 9,
    },
  });
  for (const round of [1, 2, 3]) {
    for (const [id, label] of Object.entries(suites)) {
      const hints = id === "hints_canary";
      const script = `tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`;
      // 仅读取原脚本登记的检查名，不导入或运行任何浏览器脚本。
      const source = Deno.readTextFileSync(script);
      const names = [
        ...new Set(
          Array.from(source.matchAll(/await (?:stage|check)\(\s*"([^"\n]+)"/g), (m) => m[1]),
        ),
      ];
      const checks = hints ? hintCases(names, 9) : names.map((name) => ({ name, durationMs: 1 }));
      const evidence = {
        launches: hints || id === "smart_selection_handoff" ? 2 : 1,
        forced: false,
        cleanupFailed: false,
        passed: checks.length,
        ...(hints
          ? {
            plansVerified: true,
            frozenPlan: 4,
            candidatePlan: 9,
            frozen: 16,
            candidate: names.length,
            focused: true,
            equal: true,
          }
          : { expected: names.length, completed: true, failed: [] }),
      };
      if (id === "smart_selection" || id === "smart_selection_lifecycle") {
        const box = {
          innerWidth: 1280,
          innerHeight: 900,
          outerWidth: 1440,
          outerHeight: 1100,
          elapsedMs: 2,
        };
        evidence.viewport = round === 1 ? { passed: true, polls: 0, before: box, elapsedMs: 2 } : {
          passed: true,
          polls: 1,
          before: { ...box, outerHeight: 875, elapsedMs: 1 },
          after: box,
          elapsedMs: 3,
        };
        evidence.viewport.initial = { ...box, innerWidth: 800, innerHeight: 600, elapsedMs: 0 };
        evidence.viewport.suite = label.replace(" E2E", "");
        const steps = id === "smart_selection"
          ? ["首次激活", "加载来源页", "设置视口", "激活来源页"]
          : ["设置视口", "激活来源页", "加载来源页"];
        if (round !== 1) steps.push("建立窗口会话", "查询外窗", "调整外窗");
        evidence.viewport.steps = steps.map((name) => ({ name, elapsedMs: 1 }));
      }
      if (round === 3 && id === "smart_selection_lifecycle") {
        if (scenario === "forced") evidence.forced = true;
        if (scenario === "count") evidence.expected = evidence.passed = 1;
        if (scenario === "expected") evidence.expected++;
        if (scenario === "viewport") delete evidence.viewport;
        if (scenario === "initial") delete evidence.viewport.initial;
        if (scenario === "dimensions") evidence.viewport.after.outerHeight = 899;
        if (scenario === "timing") delete evidence.viewport.before.elapsedMs;
        if (scenario === "checks") checks[1] = checks[0];
      }
      if (round === 3 && id === "smart_selection_handoff" && scenario === "launch") {
        evidence.launches = 1;
      }
      if (round === 2 && hints) {
        if (scenario === "focus") evidence.focused = false;
        if (scenario === "lostFocus") {
          checks.find((c) => c.plan === 9 && c.name.includes("悬停和聚焦")).name = names[0];
        }
        if (scenario === "frozen") evidence.frozen = 15;
      }
      add(
        `第 ${round} 轮 · ${label}`,
        { script, round, exitCode: 0, timedOut: false, evidence },
        checks,
      );
    }
  }
  add("清理本次隔离资源", {});
  if (scenario === "round") stages[12].round = 1;
  if (scenario === "badLog") stages[1].log = "../verify/verify.log";
  if (scenario === "mismatchLog") stages[1].durationMs = 1;
  if (scenario === "fail") stages[10].status = "failed";
  return { ...report, status: scenario === "fail" ? "failed" : "passed", rounds: 3, stages };
}

function linuxRuntime(target) {
  const arm = target === native;
  const translated = !arm && Deno.build.arch !== "x86_64";
  return {
    linuxTarget: target,
    platform: {
      platform: arm ? "linux/arm64" : "linux/amd64",
      image: "browser-toolbox-ci:ubuntu26.04-" + (arm ? "arm64-153" : "amd64"),
      imageId: "sha256:" + build,
      engine: arm ? "linux/arm64" : "linux/amd64",
      translated,
      seccomp: browserDigest,
      host: arm ? Deno.build.os + "/aarch64" : Deno.build.os + "/" + Deno.build.arch,
      hostKernelArch: arm ? (Deno.build.os === "darwin" ? "arm64" : "aarch64") : "x86_64",
    },
    environment: {
      linuxTarget: target,
      os: "ubuntu",
      release: "26.04",
      display: "1920x1080x24",
      arch: arm ? "aarch64" : "x86_64",
      deno: "2.9.5",
      tar: translated ? "bsdtar 3.8.5" : "tar (GNU tar) 1.35",
      chrome: "Google Chrome for Testing " + (arm ? armBrowser : browser),
      kernelArch: arm ? "aarch64" : "x86_64",
    },
  };
}

function linuxWrappers(inner) {
  const { startedAt, finishedAt } = inner;
  const make = (name, file, start, end) => ({
    name,
    log: "linux.logs/" + file + ".log",
    status: "passed",
    startedAt: start,
    finishedAt: end,
    durationMs: Date.parse(end) - Date.parse(start),
  });
  return [
    make("本机 Docker 与镜像核对", "image", startedAt, startedAt),
    make("冻结 Git 历史和当前工作区快照", "snapshot", startedAt, startedAt),
    { ...make("Linux 独立无头统一验证", "verify", startedAt, finishedAt), exitCode: 0 },
    make("清理本次私有快照", "cleanup", finishedAt, finishedAt),
  ];
}

function frozenHistory(commit) {
  const { baselineCommit } = read("tests/fixtures/runtime_compat_contracts.json");
  return {
    HEAD: commit,
    [baselineCommit]: baselineCommit,
    "0603cf00": "0603cf00f64bb8eca45ad0b306472b033927fc1b",
    "v0.1.16": "8b6b461cd6641e2ecd284e15ab523d80ce715dbf",
  };
}

function linux(report, dir, scenario) {
  const hash = createHash("sha256");
  const files = git("ls-files", "-co", "--exclude-standard", "-z").split("\0")
    .filter((file) => Boolean(file) && isSourceFile(file))
    .sort();
  for (const file of files) {
    const bytes = Deno.readFileSync(file);
    const mode = Deno.statSync(file).mode & 0o111 ? 0o755 : 0o644;
    hash.update(JSON.stringify([file, mode, bytes.length])).update(bytes);
  }
  const source = { files: files.length, sha256: hash.digest("hex") };
  if (scenario === "wrongTree") source.sha256 = build;
  const inner = verification(report, join(dir, "linux.logs"), scenario, false);
  inner.finishedAt = now();
  source.dirty = inner.dirty;
  if (scenario === "linuxSkip") {
    inner.stages.find((stage) => stage.status === "skipped").reason =
      "按用户要求不启动有头专项：tests/e2e/canary/e2e_help_canary.js";
  }
  const verificationPath = "linux.logs/verify.json";
  json(join(dir, verificationPath), inner);
  const log = "linux.logs/verify.log";
  const wrappers = linuxWrappers(inner);
  for (const stage of wrappers) {
    Deno.writeTextFileSync(join(dir, stage.log), "模拟容器验证\n", { createNew: true });
  }
  const nested = JSON.parse(
    JSON.stringify(
      inner,
      (_, item) =>
        typeof item === "string" && item.startsWith("browser-toolbox-runtime-")
          ? "linux.logs/" + item
          : item,
    ),
  );
  const summary = publicVerification(inner);
  if (scenario === "linuxSummary") summary.sha256 = build;
  if (scenario === "linuxSkipped") summary.skipped = { "有界面对照 · 设置": 14 };
  if (scenario === "linuxOuter") nested.stages[2].durationMs = 17;
  if (scenario === "linuxPaths") nested.runtimeBaselineGroups[0].paths.reverse();
  if (scenario === "linuxStore") nested.artifacts.artifacts[0].sha256 = build;
  const history = frozenHistory(report.commit);
  if (scenario === "linuxHistory") {
    delete history[read("tests/fixtures/runtime_compat_contracts.json").baselineCommit];
  }
  return {
    ...report,
    mode: scenario === "probe" ? "probe" : "verify",
    verification: verificationPath,
    ...linuxRuntime(scenario === "arm" ? native : standard),
    history,
    source,
    summary,
    status: inner.status,
    artifacts: nested.artifacts,
    dirty: nested.dirty,
    browser: nested.browser,
    runtimeBaselineGroups: nested.runtimeBaselineGroups,
    stages: [
      ...wrappers.slice(0, 3),
      ...nested.stages.map((item) => ({ ...item, log })),
      wrappers[3],
    ],
  };
}

// 此函数只由临时仓库中的三个替身脚本调用。所有场景开关仅存在于测试仓库。
export async function simulatedChild(name) {
  const [arg, file] = Deno.args;
  assert.equal(arg, "--report");
  assert.equal(Deno.args.length, 2);
  assert(isAbsolute(file));
  assert.equal(basename(file), name + ".json");
  assert.equal(Deno.env.get("BROWSER_TOOLBOX_ALLOW_HEADED_TESTS"), "false");
  assert.equal(Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS"), "true");
  assert.equal(
    Deno.env.get("BROWSER_TOOLBOX_VERIFY_NO_RETRY"),
    name === "verify" ? "true" : undefined,
  );
  assert(!Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL"));
  assert(!Deno.env.get("BROWSER_TOOLBOX_E2E_NATIVE_POPUP_ONLY"));
  assert.equal(
    Deno.env.get("BROWSER_TOOLBOX_CI_SECCOMP_PROFILE"),
    name === "linux" ? join(Deno.cwd(), base, "policy.json") : undefined,
  );
  const scenario = Deno.readTextFileSync(join(base, "scenario"));
  assert.equal(
    Deno.env.get("BROWSER_TOOLBOX_CI_LINUX_TARGET"),
    name === "linux" && scenario === "arm" ? native : undefined,
  );
  assert.equal(Deno.env.get("BROWSER_TOOLBOX_CI_DENO_VOLUME"), undefined);
  assert.equal(Deno.env.get("CI_DENO_VOLUME"), undefined);
  const event = (label) =>
    Deno.writeTextFileSync(join(base, "order"), name + label + "\n", { append: true });
  event("+");
  const report = { startedAt: now(), commit: git("rev-parse", "HEAD").trim() };
  const dir = dirname(file);
  // 让 18 份模拟报告的毫秒级启动时间都严格落在当前进程时段内。
  await new Promise((resolve) => setTimeout(resolve, 25));
  console.error("模拟记录 /Users/private-user/project ws://127.0.0.1:1234/private-session");
  if (scenario === "absent") return;
  let data;
  if (name === "verify") {
    data = verification(report, dir, scenario, true);
    json(join(dir, "verify-extra.json"), {
      address: "ws://127.0.0.1:1234/private-session",
      path: "/Users/private-user/project",
    });
    if (scenario === "edit") Deno.writeTextFileSync("new.js", "const changed = true;");
  } else if (name === "stability") data = stability(report, dir, scenario);
  else data = linux(report, dir, scenario);
  json(file, { ...data, finishedAt: now() });
  if (scenario === "fail" && name === "stability") Deno.exitCode = 7;
  if (scenario === "nonzero" && name === "verify") Deno.exitCode = 8;
  event("-");
}

async function fixture(action) {
  const tmp = Deno.realPathSync(Deno.makeTempDirSync({ prefix: "bt-preflight-" }));
  try {
    const repo = join(tmp, "repo");
    const work = join(repo, base);
    Deno.mkdirSync(work, { recursive: true });
    Deno.mkdirSync(join(repo, "scripts/ci/ci_linux"), { recursive: true });
    Deno.mkdirSync(join(repo, "tests/build_tests"), { recursive: true });
    Deno.mkdirSync(join(repo, "tests/fixtures"));
    for (
      const file of [
        cli,
        hook,
        "scripts/ci/ci_verification_report.js",
        "scripts/ci/ci_linux/prepare_seccomp.js",
        "scripts/release/source_filter.js",
        ...[
          "runtime_host",
          "command_runtime",
          "configuration_migration",
          "input_canary",
          "find_canary",
          "visual_canary",
          "dynamic_editors_canary",
        ].map((id) => `tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`),
        "scripts/ci/ci_runtime_evidence.js",
        "tests/e2e/helpers/hints_snapshot_comparison.js",
        "scripts/perf/runtime_performance.js",
        "tests/fixtures/ci_runtime_samples.js",
        "tests/fixtures/runtime_compat_contracts.json",
        ...Object.keys(suites).map((id) => `tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`),
      ]
    ) {
      Deno.mkdirSync(dirname(join(repo, file)), { recursive: true });
      Deno.copyFileSync(new URL("../../" + file, import.meta.url), join(repo, file));
    }
    // 隔离仓库无外部缓存。仅为 runtime_performance 的 isAbsolute 与 normalize 提供等价 POSIX 路径函数。
    json(join(repo, "deno.json"), { imports: { "@std/path": "node:path" } });
    Deno.copyFileSync(
      new URL(import.meta.url),
      join(repo, "tests/build_tests/ci_preflight_test.js"),
    );
    for (const name of ["verify", "stability", "linux"]) {
      const script = name === "verify" ? "verify.js" : `ci_${name}.js`;
      Deno.writeTextFileSync(
        join(repo, "scripts/ci", script),
        [
          'import { simulatedChild } from "../../tests/build_tests/ci_preflight_test.js";',
          `await simulatedChild("${name}");`,
        ].join("\n"),
      );
    }
    Deno.writeTextFileSync(join(repo, ".gitignore"), "/local-development/\n");
    // 不继承发起测试的仓库、钩子、用户 Git 配置或认证状态。
    const env = {
      PATH: dirname(Deno.execPath()) + ":" + Deno.env.get("PATH"),
      HOME: tmp,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      DENO_DIR: join(tmp, "cache"),
      DENO_NO_UPDATE_CHECK: "1",
      PUPPETEER_EXECUTABLE_PATH: Deno.execPath(),
      BROWSER_TOOLBOX_ALLOW_HEADED_TESTS: "true",
      BROWSER_TOOLBOX_VERIFY_NO_RETRY: "false",
      BROWSER_TOOLBOX_E2E_BROWSER_URL: "invalid",
      BROWSER_TOOLBOX_E2E_NATIVE_POPUP_ONLY: "true",
      BROWSER_TOOLBOX_CI_SECCOMP_PROFILE: join(work, "policy.json"),
      BROWSER_TOOLBOX_CI_DENO_VOLUME: "discard",
      CI_DENO_VOLUME: "discard",
    };
    const command = async (program, args, stdin = "", variables = env) => {
      const child = new Deno.Command(program, {
        args,
        cwd: repo,
        env: variables,
        clearEnv: true,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      const writer = child.stdin.getWriter();
      if (stdin) await writer.write(new TextEncoder().encode(stdin));
      await writer.close();
      const result = await child.output();
      const decode = (value) => new TextDecoder().decode(value);
      return { code: result.code, out: decode(result.stdout), error: decode(result.stderr) };
    };
    const localGit = async (...args) => {
      const result = await command("git", ["-c", "core.hooksPath=/dev/null", ...args]);
      assert.equal(result.code, 0, "临时仓库初始化失败");
      return result.out.trim();
    };
    await localGit("init", "-q", "--template=", "--initial-branch=fixture");
    await localGit("add", ".");
    await localGit(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "--no-gpg-sign",
      "-qm",
      "Prepare isolated test fixtures",
    );
    const head = await localGit("rev-parse", "HEAD");
    const scenario = (input) => Deno.writeTextFileSync(join(work, "scenario"), input);
    const target = (value) => env.BROWSER_TOOLBOX_CI_LINUX_TARGET = value;
    const report = (id) => join(work, id, "preflight.json");
    const cliArgs = ["run", "--frozen", "-A", cli];
    const run = (...args) => command(Deno.execPath(), [...cliArgs, ...args]);
    const order = () => Deno.readTextFileSync(join(work, "order")).trim().split("\n");
    const refs = (sha) => `refs/heads/fixture ${sha} refs/heads/fixture ${"0".repeat(40)}\n`;
    const push = (sha, args = []) => command("sh", [hook, ...args], refs(sha));
    // 人工入口使用独立环境。混用预推时也提供有效引用，避免因空输入而误判为拒绝模式。
    const host = (args, conflict = {}) => {
      const vars = { ...env };
      delete vars.BROWSER_TOOLBOX_CI_LINUX_TARGET;
      delete vars.BROWSER_TOOLBOX_CI_SECCOMP_PROFILE;
      const stdin = args.includes("--pre-push") ? refs(head) : "";
      return command(Deno.execPath(), [...cliArgs, ...args], stdin, { ...vars, ...conflict });
    };
    await action({ repo, work, head, localGit, scenario, report, run, order, push, target, host });
  } finally {
    Deno.removeSync(tmp, { recursive: true });
  }
}

test("稳定性报告根、准备、专项与清理均不得携带超时或重试标记", () => {
  const dir = Deno.makeTempDirSync({ prefix: "bt-stability-details-" });
  try {
    const report = stability({ startedAt: now() }, dir, "partial", true);
    report.finishedAt = now();
    const check = () => checkStability(report, { browser, sha256: build, dirty: true });
    check();
    const proof = report.stages[1].evidence;
    delete proof.cleanupFailed;
    assert.throws(check, /启动或清理异常/);
    proof.cleanupFailed = true;
    assert.throws(check, /启动或清理异常/);
    proof.cleanupFailed = false;
    for (const item of [report, report.stages[0], report.stages[1], report.stages.at(-1)]) {
      for (
        const [key, value] of Object.entries({ timedOut: true, retries: 1, retryReason: "CDP" })
      ) {
        const saved = item[key];
        item[key] = value;
        assert.throws(check, /失败、超时或重试/);
        if (saved === undefined) delete item[key];
        else item[key] = saved;
      }
    }
    check();
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

test("完整 Linux 复核要求本轮快照、冻结提交、归档工具和有序准备清理证据", () => {
  const source = { commit: "a".repeat(40), dirty: true, files: 701, sourceSha256: build };
  const startedAt = new Date(0).toISOString(), finishedAt = new Date(100).toISOString();
  const inner = { startedAt, finishedAt, stages: [{ name: "测试", status: "passed" }] };
  const wrappers = linuxWrappers(inner);
  const report = {
    ...linuxRuntime(standard),
    startedAt,
    finishedAt,
    status: "passed",
    mode: "verify",
    commit: source.commit,
    history: frozenHistory(source.commit),
    source: { files: source.files, sha256: build, dirty: true },
    stages: [...wrappers.slice(0, 3), ...inner.stages, wrappers[3]],
  };
  const check = (value, data = inner) =>
    validateLinuxReport(value, source, standard, data, browserDigest);
  check(report);
  for (
    const [change, reason] of [
      [(r) => r.source.dirty = false, /快照/],
      [(r) => r.source.files--, /快照/],
      [(r) => r.source.sha256 = "0".repeat(64), /快照/],
      [(r) => r.history["0603cf00"] = "0603cf00" + "1".repeat(32), /历史/],
      [(r) => r.history["v0.1.16"] = "d".repeat(40), /历史/],
      [(r) => r.platform.seccomp = "docker-default", /环境/],
      [(r) => delete r.environment.tar, /环境/],
      [
        (r) => r.environment.tar = r.platform.translated ? "tar (GNU tar) 1.35" : "bsdtar 3.8",
        /环境/,
      ],
      [(r) => r.stages.splice(1, 1), /准备/],
      [(r) => r.stages.pop(), /清理/],
      [(r) => r.stages[0].log = r.stages[1].log, /日志/],
      [(r) => r.stages.at(-1).startedAt = startedAt, /时段/],
      [(r) => r.stages[1].timedOut = true, /超时/],
      [(r) => r.stages.at(-1).retries = 1, /重试/],
      [(r) => r.retryReason = "CDP", /重试/],
    ]
  ) {
    const copy = structuredClone(report);
    change(copy);
    assert.throws(() => check(copy), reason);
  }
  assert.throws(() => check(report, { ...inner, finishedAt: new Date(101).toISOString() }), /时段/);
  check(report);
});

test("内层验证以构建身份核对 37 份明细，五份提示缺聚焦、对照值或错配均拒绝", () => {
  const dir = Deno.makeTempDirSync({ prefix: "bt-verify-details-" });
  const source = { commit: "a".repeat(40), dirty: true, files: 701 };
  try {
    const report = verification(
      {
        commit: source.commit,
        startedAt: new Date(0).toISOString(),
        finishedAt: new Date(100).toISOString(),
      },
      dir,
      "partial",
      false,
      source.dirty,
    );
    const check = () => checkVerify(dir, report, source);
    assert.equal(check().browser, browser);
    const minimal = { commit: source.commit, dirty: source.dirty };
    assert.equal(checkVerify(dir, report, minimal).browser, browser);
    const skipped = structuredClone(report);
    skipped.stages.find((stage) => stage.status === "skipped").exitCode = 1;
    assert.throws(() => checkVerify(dir, skipped, source), /退出码/);
    for (
      const flag of [
        { timedOut: true },
        { retries: 1 },
        { retryReason: "CDP" },
        { runtimeFirstAttemptReport: "first.json" },
        { error: "失败" },
      ]
    ) {
      assert.throws(() => checkVerify(dir, { ...report, ...flag }, source), /失败、超时或重试/);
      const copy = structuredClone(report);
      Object.assign(copy.stages[0], flag);
      assert.throws(() => checkVerify(dir, copy, source), /失败、超时或重试/);
    }
    for (const group of report.runtimeBaselineGroups) {
      const copy = structuredClone(report);
      const i = copy.stages.findIndex((s) => s.group === group.group);
      copy.stages.splice(i + 2, 0, copy.stages.pop());
      assert.throws(() => checkVerify(dir, copy, source), /不相邻/);
    }
    for (
      const ref of [
        report.runtimeBaselineGroups[0].paths[0],
        report.stages.findLast((s) => s.runtimeReport).runtimeReport,
      ]
    ) {
      const file = join(dir, ref);
      const original = Deno.readTextFileSync(file);
      const sample = JSON.parse(original);
      assert.equal(sample.checks.length, sample.baseline ? 8 : 15);
      sample.checks.pop();
      Deno.writeTextFileSync(file, JSON.stringify(sample));
      assert.throws(check, /运行时行为/);
      delete sample.checks;
      Deno.writeTextFileSync(file, JSON.stringify(sample));
      assert.throws(check, /运行时行为/);
      assert.throws(() => checkVerify(dir, report, minimal), /运行时行为/);
      Deno.writeTextFileSync(file, original);
    }
    assert.throws(() => checkVerify(dir, report, { ...source, commit: "b".repeat(40) }));
    const rejects = (name, mutate) => {
      const file = join(dir, "verify-" + name + ".json");
      const original = Deno.readTextFileSync(file);
      const data = JSON.parse(original);
      mutate(data);
      Deno.writeTextFileSync(file, JSON.stringify(data));
      assert.throws(check, new RegExp("verify-" + name));
      Deno.writeTextFileSync(file, original);
    };
    for (
      const name of ["hints-canary", "vomnibar-hints", "marks-hints", "ui-hints", "pages-hints"]
    ) {
      rejects(name, (d) => d.checks = d.checks.filter((c) => !c.name.includes("悬停和聚焦")));
    }
    const swap = (name) => (detail) => {
      for (const key of Object.keys(detail)) delete detail[key];
      Object.assign(detail, read(join(dir, "verify-" + name + ".json")));
    };
    rejects("pages-hints", swap("configuration"));
    rejects("pages-hints", swap("ui-hints"));
    rejects("pages-hints", (d) => delete d.comparisons.compat);
    rejects("pages-hints", (d) => d.comparisons.canary.frameFocus = false);
    rejects("pages-hints", (d) => {
      d.browsers[1].values.incognito = d.comparisons.canary.incognito = false;
    });
    rejects("pages-hints", (d) => d.browsers[1].initial[0].plan = 5);
    rejects("pages-hints", (d) => d.browsers.reverse());
    rejects("pages-hints", (d) => d.browsers[0].initial.pop());
    rejects("pages-hints", (d) => {
      delete d.browsers[0].values.alphabet;
      delete d.comparisons.compat.alphabet;
    });
    rejects("pages-hints", (d) => d.checks[0].durationMs = -1);
    rejects("pages-hints", (d) => d.checks[1] = d.checks[0]);
    rejects("pages-hints", (d) => d.checks.reverse());
    rejects("pages-input", swap("pages-dynamic-editors"));
    rejects("pages-dynamic-editors", swap("pages-input"));
    rejects("find-command-runtime", swap("visual-command-runtime"));
    rejects("visual-find", (d) => d.browsers[0].version = "Chrome/" + armBrowser);
    rejects("configuration", (d) => d.startedAt = new Date(101).toISOString());
    rejects("configuration", (d) => d.versions[2].version = "1.3.1");
    for (const versions of [[], {}, [{ version: "1.3.3" }]]) {
      rejects("configuration", (d) => d.versions = versions);
    }
    for (
      const name of [
        "configuration",
        "command-runtime",
        "pages-input",
        "pages-find",
        "visual-canary",
        "marks-visual",
        "pages-dynamic-editors",
      ]
    ) {
      rejects(name, (d) => d.checks.pop());
      rejects(name, (d) => d.checks[0] = d.checks[1]);
    }
    rejects("marks-visual", (d) => d.checks.splice(13, 1));
    rejects("command-runtime", (d) => d.checks[0].timedOut = true);
    rejects("pages-input", (d) => d.retries = 1);
    assert.equal(check().browser, browser);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

const completed = ["verify+", "verify-", "stability+", "stability-", "linux+", "linux-"];
const acceptance = "--manual-acceptance";
const hostOrder = ["verify+", "verify-", "stability+", "stability-"];
const hostFields = { mode: "manual-acceptance", linuxTarget: null, seccomp: null };

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const wrongLog = /人工验收阶段与原始启动日志不匹配/;

async function blocked(host, args, env = {}) {
  const result = await host(args, env);
  assert.equal(result.code, 1, result.out);
  assert.match(result.error, /统一检查已拦截/);
  return result.error;
}

// 只改临时夹具中的指定字节，每次都从未经改写的同一批证据出发。
async function rejectEdit(host, file, edits, flags = [acceptance]) {
  const saved = edits.map(([path]) => [path, Deno.readTextFileSync(path)]);
  try {
    for (const [path, text] of edits) Deno.writeTextFileSync(path, text);
    const error = await blocked(host, ["--review", file, ...flags]);
    for (const [path, text] of edits) assert.equal(Deno.readTextFileSync(path), text);
    return error;
  } finally {
    for (const [path, text] of saved) Deno.writeTextFileSync(path, text);
  }
}

// 在原夹具的同一批次里同步改阶段文件和外层摘要，区分摘要不符与内容不合规。
async function rejectStageEdits(host, file, replacements, reason, flags = [acceptance]) {
  function* paths(dir, prefix = "") {
    for (const entry of Deno.readDirSync(join(dir, prefix))) {
      const path = prefix + entry.name;
      if (entry.isDirectory) yield* paths(dir, path + "/");
      else {
        assert(entry.isFile);
        yield path;
      }
    }
  }
  const data = read(file);
  const edits = [];
  for (const [ref, text] of replacements) {
    const stage = data.stages.find((s) => s.report === ref || s.log === ref);
    const target = join(dirname(file), ref);
    const dir = dirname(target);
    const files = [...paths(dir)].sort().map((name) => {
      const path = join(dir, name);
      return [name, digest(path === target ? text : Deno.readFileSync(path))];
    });
    assert.equal(files.length, stage.tree.count);
    stage.tree.sha256 = digest(JSON.stringify(files));
    if (ref === stage.report) stage.reportSha256 = digest(text);
    edits.push([target, text]);
  }
  edits.push([file, JSON.stringify(data)]);
  assert.match(await rejectEdit(host, file, edits, flags), reason);
}

// 复用原夹具的 Linux 失败批次。只改临时汇总和启动记录，不能借旧日志冒充人工验收。
async function rejectCut(host, file, data) {
  assert.equal(data.mode, "manual");
  assert.deepEqual(data.stages.map((s) => s.status), ["partial", "passed", "failed"]);
  const cut = { ...data, status: "partial", stages: data.stages.slice(0, 2) };
  delete cut.error;
  await rejectEdit(host, file, [[file, JSON.stringify(cut)]], []);
  Object.assign(cut, hostFields);
  await rejectEdit(host, file, [[file, JSON.stringify(cut)]]);
  const start = join(dirname(file), "start.json");
  const forged = JSON.stringify({ ...read(start), ...hostFields }, null, 2) + "\n";
  cut.startSha256 = digest(forged);
  // 暂存第三段，排除仅因目录残留而被拦截。两段原日志仍是旧模式。
  const linux = join(dirname(file), "linux");
  const saved = join(dirname(dirname(file)), "held-linux");
  Deno.renameSync(linux, saved);
  try {
    const edits = [[start, forged], [file, JSON.stringify(cut)]];
    assert.match(await rejectEdit(host, file, edits), wrongLog);
  } finally {
    Deno.renameSync(saved, linux);
  }
}

const studioCheck = "工作台与跨工具联动 E2E";

function assertVerifyStages(stages) {
  assert.equal(stages.length, 106);
  assert.deepEqual(new Set(stages.map((s) => s.name)), new Set(requiredChecks));
  assert.deepEqual(stages.filter((s) => s.name === studioCheck).map((s) => s.status), ["passed"]);
  const skipped = stages.filter((s) => s.status === "skipped");
  assert.equal(skipped.length, 14);
  assert.deepEqual(new Set(skipped.map((s) => s.name)), new Set(headed.keys()));
  assert.equal(stages.filter((s) => s.status === "passed").length, 92);
}

test("工作台 E2E 唯一登记并保留原有预检身份", () => {
  assert.equal(requiredChecks.length, 106);
  assert.equal(new Set(requiredChecks).size, 106);
  assert.equal(requiredChecks.filter((name) => name === studioCheck).length, 1);
  assert(!headed.has(studioCheck));
  // 固定 6cd6f85f 的 105 个名称和 14 对有头名称与脚本标识，排序后比较以允许调序。
  const original = requiredChecks.filter((name) => name !== studioCheck).sort();
  assert.equal(original.length, 105);
  assert.equal(
    digest(JSON.stringify(original)),
    "8d6fe815f3665dfa218ef5feb5f172388701712e84d0c5ea891ed81c9e01a2ae",
  );
  assert.equal(
    digest(JSON.stringify([...headed].sort())),
    "990e315079d7d69ab7c443d9b3e60258b85dc6f47165665875ea943a67033a9d",
  );
  const root = new URL("../../", import.meta.url);
  const source = Deno.readTextFileSync(new URL("scripts/ci/verify.js", root));
  const entries = Array.from(
    source.matchAll(/\[\s*"([^"]+)"\s*,\s*"((?:scripts|tests)\/[^"]+\.js)"\s*,?\s*\]/g),
    ([, name, path]) => [name, path],
  );
  const path = "tests/e2e/studio/e2e_studio.js";
  assert.deepEqual(entries.filter(([n, p]) => n === studioCheck || p === path), [[
    studioCheck,
    path,
  ]]);
  assert(Deno.statSync(new URL(path, root)).isFile);
});

test("人工验收只串行执行两段，复核绑定原模式、来源与完整证据", () =>
  fixture(async ({ repo, work, report, scenario, host, order, head }) => {
    scenario("partial");
    for (const [i, flags] of [[acceptance, "--pre-push"], ["--pre-push", acceptance]].entries()) {
      await blocked(host, ["--report", report("mixed-" + i), ...flags]);
    }
    await blocked(host, ["--report", report("twice"), acceptance, acceptance]);
    await blocked(host, ["--report", acceptance, report("misplaced")]);
    await blocked(host, ["--report", join(base, "relative/preflight.json"), acceptance]);
    const file = report("host");
    const dir = dirname(file);
    const source = join(repo, "new.js");
    Deno.writeTextFileSync(source, "const local = 1;");
    const result = await host(["--report", file, acceptance]);
    assert.equal(result.code, 0, result.error);
    assert.match(result.out, /Linux 未运行/);
    assert.deepEqual(order(), hostOrder);
    assert.throws(() => Deno.lstatSync(join(dir, "linux")), Deno.errors.NotFound);
    const data = read(file);
    const start = read(join(dir, "start.json"));
    for (const record of [data, start]) {
      for (const [key, value] of Object.entries(hostFields)) assert.equal(record[key], value);
      assert.equal(record.commit, head);
    }
    assert.equal(start.source.dirty, true);
    assert.deepEqual(data.before, start.source);
    assert.deepEqual(data.after, start.source);
    assert.equal(data.status, "partial");
    assert.deepEqual(data.stages.map((s) => [s.name, s.status, s.exitCode]), [
      ["verify", "partial", 0],
      ["stability", "passed", 0],
    ]);
    const startBytes = Deno.readFileSync(join(dir, "start.json"));
    assert.equal(data.startSha256, digest(startBytes));
    const logs = data.stages.map((stage) => {
      assert(!("linuxTarget" in stage) && !("seccomp" in stage));
      const script = stage.name === "verify" ? "scripts/ci/verify.js" : "scripts/ci/ci_stability.js";
      assert.equal(stage.report, `${stage.name}/${stage.name}.json`);
      assert.equal(stage.log, `${stage.name}/${stage.name}.log`);
      const log = Deno.readTextFileSync(join(dir, stage.log));
      const lines = log.split("\n");
      assert.equal(
        lines[0],
        `${stage.startedAt} deno run --frozen -A ${script} --report ${stage.report}`,
      );
      const binding = lines[1];
      assert.match(binding, /manual-acceptance/);
      assert.match(binding, /Linux 未运行/);
      const stamp = `${stage.name} ${stage.startedAt} startSha256=${data.startSha256}`;
      assert(binding.endsWith(stamp));
      assert(!lines.slice(2).some((line) => line.includes("manual-acceptance")));
      assert.doesNotMatch(log, /private-user|private-session/);
      return lines;
    });
    const verify = read(join(dir, "verify/verify.json"));
    assertVerifyStages(verify.stages);
    assert.equal(read(join(dir, "stability/stability.json")).rounds, 3);
    const review = ["--review", file, acceptance];
    const checked = await host(review);
    assert.equal(checked.code, 0, checked.error);
    assert.match(checked.out, /Linux 未运行/);
    await blocked(host, ["--review", file]);
    await blocked(host, [...review, "--pre-push"]);
    await blocked(host, [...review, acceptance]);
    const collision = /不接受显式 Linux 目标或 seccomp 配置/;
    for (
      const [key, configured] of [
        ["BROWSER_TOOLBOX_CI_LINUX_TARGET", standard],
        ["BROWSER_TOOLBOX_CI_SECCOMP_PROFILE", join(work, "policy.json")],
      ]
    ) {
      for (const value of [configured, ""]) {
        const conflict = report(key + (value ? "-set" : "-empty"));
        const env = { [key]: value };
        assert.match(await blocked(host, ["--report", conflict, acceptance], env), collision);
        assert.throws(() => Deno.lstatSync(dirname(conflict)), Deno.errors.NotFound);
        assert.match(await blocked(host, review, env), collision);
      }
    }
    for (
      const change of [
        (r) => r.stages.pop(),
        (r) => r.stages.reverse(),
        (r) => r.stages[0].retries = 1,
        (r) => r.stages[1].startedAt = r.stages[0].startedAt,
        (r) => delete r.linuxTarget,
      ]
    ) {
      const copy = structuredClone(data);
      change(copy);
      await rejectEdit(host, file, [[file, JSON.stringify(copy)]]);
    }
    await rejectEdit(host, file, [[source, "const local = 2;"]]);
    await rejectEdit(host, file, [[join(dir, "stability/stability.log"), "替换日志"]]);
    const [first, second] = data.stages;
    const [verifyLog, stabilityLog] = logs;
    const stale = verifyLog[1].replace(data.startSha256, digest("其他批次"));
    for (
      const edits of [
        [[first.log, verifyLog.with(1, stale).join("\n")]],
        [[second.log, stabilityLog.toSpliced(1, 1).join("\n")]],
        [[second.log, stabilityLog.toSpliced(2, 0, stabilityLog[1]).join("\n")]],
        [
          [first.log, verifyLog.with(1, stabilityLog[1]).join("\n")],
          [second.log, stabilityLog.with(1, verifyLog[1]).join("\n")],
        ],
      ]
    ) await rejectStageEdits(host, file, edits, wrongLog);
    // 旧入口允许最小清单之外的合法成功项，人工验收只接受完整 106 项。
    verify.stages.push({ name: "额外成功项", status: "passed", durationMs: 1 });
    assert.equal(checkVerify(join(dir, "verify"), verify, start.source).browser, browser);
    const extra = [[first.report, JSON.stringify(verify)]];
    await rejectStageEdits(host, file, extra, /人工验收验证范围不符/);
    Deno.mkdirSync(join(dir, "linux"));
    await blocked(host, review);
    assert.deepEqual(read(file), data);
    assert.deepEqual(order(), hostOrder);
  }));

test("人工验收不放宽性能和三轮证据，保留首败、退出码与日志，不重跑", () =>
  fixture(async ({ report, scenario, host, order }) => {
    const events = [];
    for (
      const [issue, count, code, reason] of [
        ["budget", 1, 0, /方案 9 运行时原始采样或性能复算失败/],
        ["round", 2, 0, /稳定性专项缺失、顺序错误/],
        ["fail", 2, 7, /子进程退出码非零/],
      ]
    ) {
      scenario(issue);
      const file = report(issue);
      const result = await host(["--report", file, acceptance]);
      assert.equal(result.code, 1, issue);
      assert.match(result.out, /开始 verify/, result.error);
      const failed = read(file);
      assert.equal(failed.mode, "manual-acceptance");
      assert.equal(failed.status, "failed");
      assert.equal(failed.stages.length, count);
      assert.match(failed.error, reason);
      const last = failed.stages.at(-1);
      assert.equal(last.name, count === 1 ? "verify" : "stability");
      assert.equal(last.status, "failed");
      assert.equal(last.error, failed.error);
      assert.equal(last.exitCode, code);
      const log = Deno.readTextFileSync(join(dirname(file), last.log));
      assert.match(log, new RegExp("退出码 " + code));
      events.push(...hostOrder.slice(0, count * 2));
      assert.deepEqual(order(), events);
      if (issue === "fail") {
        await blocked(host, ["--review", file, acceptance]);
        await blocked(host, ["--report", file, acceptance]);
        assert.deepEqual(read(file), failed);
        assert.deepEqual(order(), events);
      }
    }
  }));

test("三阶段反向混拼时，默认复核拒绝带人工验收标记的主机日志", () =>
  fixture(async ({ report, run, scenario, order }) => {
    scenario("partial");
    const file = report("mixed-logs");
    const result = await run("--report", file);
    assert.equal(result.code, 0, result.error);
    const original = Deno.readTextFileSync(file);
    const data = JSON.parse(original);
    assert.equal(data.mode, "manual");
    assert.deepEqual(data.stages.map((s) => s.name), ["verify", "stability", "linux"]);
    const checkOriginal = async () => {
      const reviewed = await run("--review", file);
      assert.equal(reviewed.code, 0, reviewed.error);
      assert.equal(Deno.readTextFileSync(file), original);
      assert.deepEqual(order(), completed);
    };
    await checkOriginal();
    // 假设前两段来自同源、同一启动时刻的人工批次。保留三阶段原启动件和完整第三段。
    const dir = dirname(file);
    const start = read(join(dir, "start.json"));
    const acceptanceSha = digest(JSON.stringify({ ...start, ...hostFields }, null, 2) + "\n");
    assert.notEqual(acceptanceSha, data.startSha256);
    const notice = "[manual-acceptance] 人工验收仅执行 verify、stability，Linux 未运行。";
    const logs = data.stages.slice(0, 2).map(({ name, startedAt, log }) => {
      const lines = Deno.readTextFileSync(join(dir, log)).split("\n");
      const binding = `${notice} ${name} ${startedAt} startSha256=${acceptanceSha}`;
      return [log, lines.toSpliced(1, 0, binding).join("\n")];
    });
    const reason = /三阶段批次不能使用人工验收阶段日志/;
    for (const edits of [[logs[0]], [logs[1]], logs]) {
      await rejectStageEdits((args) => run(...args), file, edits, reason, []);
    }
    await checkOriginal();
  }));

test("统一预检串行核对三组原始证据并脱敏，精确保留 14 项有头跳过", () =>
  fixture(async ({ repo, report, run, scenario, order, head, host }) => {
    assert.equal(requiredChecks.length, 106);
    assert.equal(new Set(requiredChecks).size, 106);
    assert.equal(new Set(requiredReports).size, 37);
    assert.equal(headed.size, 14);
    scenario("partial");
    Deno.writeTextFileSync(join(repo, "new.js"), "const trackedLater = true;");
    const target = report("first");
    const dir = dirname(target);
    const result = await run("--report", target);
    assert.equal(result.code, 0, result.error);
    assert.deepEqual(order(), completed);
    const data = read(target);
    assert.equal(data.commit, head);
    assert.equal(data.linuxTarget, standard);
    assert.equal(read(join(dir, "start.json")).linuxTarget, standard);
    assert.equal(data.before.dirty, true);
    assert.deepEqual(data.before, data.after);
    assert.deepEqual(data.stages.map((stage) => stage.status), ["partial", "passed", "partial"]);
    assert.equal(data.status, "partial");
    for (const stage of data.stages) {
      assert(stage.durationMs > 0);
      assert.match(stage.reportSha256, /^[a-f0-9]{64}$/);
      assert.doesNotMatch(
        Deno.readTextFileSync(join(dir, stage.log)),
        /private-user|private-session/,
      );
    }
    const verify = join(dir, "verify");
    const summary = read(join(verify, "verify.json"));
    assertVerifyStages(summary.stages);
    const profiles = new Set(), builds = new Set();
    const groups = summary.runtimeBaselineGroups;
    const plans = summary.stages.filter((stage) => stage.runtimeReport);
    for (const [i, { paths }] of groups.entries()) {
      for (const file of paths) {
        assert(!isAbsolute(file));
        const data = read(join(verify, file));
        profiles.add(data.profile);
        builds.add(data.extensionPath);
      }
      for (const stage of plans.slice(i * 3, i * 3 + 3)) {
        assert(!isAbsolute(stage.runtimeReport));
        const data = read(join(verify, stage.runtimeReport));
        assert.deepEqual(data.performance.baselineComparison.paths, paths);
        assert.deepEqual(stage.runtimeBaseline.paths, paths);
        profiles.add(data.profile);
        builds.add(data.extensionPath);
      }
    }
    assert.equal(profiles.size, 18);
    assert.equal(builds.size, 10);
    const first = summary.runtimeBaselineGroups[0].paths[0];
    assert(!isAbsolute(first));
    const sample = read(join(verify, first));
    assert.deepEqual(sample.performance, createRuntimeSamples(1).baselines[0].performance);
    assert.match(sample.profile, /^\/isolated\/profiles\/[a-f0-9]{64}$/);
    assert.match(sample.extensionPath, /^\/isolated\/builds\/[a-f0-9]{64}$/);
    assert.equal(data.stages[2].build.sha256, "c".repeat(64));
    assert.doesNotMatch(
      Deno.readTextFileSync(join(verify, "verify-extra.json")),
      /private-user|private-session/,
    );
    const original = Deno.readTextFileSync(target);
    assert.equal((await run("--review", target)).code, 0);
    assert.equal(data.mode, "manual");
    await blocked(host, ["--review", target, acceptance]);
    for (const patch of [{ retries: 1 }, { timedOut: true }, { retryReason: "CDP" }]) {
      for (const top of [true, false]) {
        const changed = JSON.parse(original);
        Object.assign(top ? changed : changed.stages[1], patch);
        Deno.writeTextFileSync(target, JSON.stringify(changed));
        const rejected = await run("--review", target);
        assert.equal(rejected.code, 1);
        assert.match(rejected.error, top ? /本批次检查未成功完成/ : /阶段顺序、来源或结果异常/);
        Deno.writeTextFileSync(target, original);
      }
    }
    assert.notEqual((await run("--report", target)).code, 0);
    assert.notEqual((await run("--review", target, "--pre-push")).code, 0);
    assert.notEqual((await run("--review", join(verify, "verify.json"))).code, 0);
    Deno.writeTextFileSync(join(repo, "new.js"), "const trackedLater = null;");
    assert.notEqual((await run("--review", target)).code, 0);
    Deno.writeTextFileSync(join(repo, "new.js"), "const trackedLater = true;");
    const log = join(dir, "verify/verify.log");
    const saved = Deno.readTextFileSync(log);
    Deno.writeTextFileSync(log, "替换日志");
    assert.notEqual((await run("--review", target)).code, 0);
    Deno.writeTextFileSync(log, saved);
    Deno.removeSync(join(dir, "start.json"));
    assert.notEqual((await run("--review", target)).code, 0);
    assert.equal(Deno.readTextFileSync(target), original);
    assert.deepEqual(order(), completed);
  }));

test("子进程故意失败后留存首个失败及其日志，拦截后续阶段与重用", () =>
  fixture(async ({ report, run, scenario, order }) => {
    scenario("fail");
    const target = report("failed");
    const result = await run("--report", target);
    assert.notEqual(result.code, 0);
    assert.deepEqual(order(), completed.slice(0, 4));
    const failed = read(target);
    assert.equal(failed.status, "failed");
    assert.equal(failed.stages.at(-1).exitCode, 7);
    const dir = dirname(target);
    assert.equal(read(join(dir, "stability/stability.json")).stages[10].status, "failed");
    assert.match(Deno.readTextFileSync(join(dir, "stability/stability.log")), /退出码 7/);
    assert.notEqual((await run("--review", target)).code, 0);
    assert.notEqual((await run("--report", target)).code, 0);
    assert.deepEqual(order(), completed.slice(0, 4));
  }));

test("异常报告、缺项、重试、旧时间、伪造摘要、探针、越界路径和源码变更都不能放行", () =>
  fixture(async ({ report, run, scenario, order, host }) => {
    let count = 0;
    for (
      const [issue, stages] of [
        ["all", 1],
        ["linuxAll", 3],
        ["wrongSkip", 1],
        ["missing", 1],
        ["missingDetail", 1],
        ["detailFailure", 1],
        ["retry", 1],
        ["wrongCommit", 1],
        ["old", 1],
        ["nonzero", 1],
        ["absent", 1],
        ["lostRaw", 1],
        ["lostP95", 1],
        ["metric", 1],
        ["overLimit", 1],
        ["budget", 1],
        ["mixed", 1],
        ["reused", 1],
        ["round", 2],
        ["badLog", 2],
        ["forced", 2],
        ["launch", 2],
        ["viewport", 2],
        ["initial", 2],
        ["dimensions", 2],
        ["timing", 2],
        ["count", 2],
        ["expected", 2],
        ["focus", 2],
        ["lostFocus", 2],
        ["frozen", 2],
        ["checks", 2],
        ["mismatchLog", 2],
        ["probe", 3],
        ["wrongTree", 3],
        ["linuxHistory", 3],
        ["linuxBudget", 3],
        ["linuxSummary", 3],
        ["linuxSkip", 3],
        ["linuxSkipped", 3],
        ["linuxOuter", 3],
        ["linuxPaths", 3],
        ["linuxStore", 3],
        ["edit", 1],
      ]
    ) {
      scenario(issue);
      const target = report(issue);
      const result = await run("--report", target);
      assert.notEqual(result.code, 0, issue);
      const data = read(target);
      assert.equal(data.status, "failed", issue);
      assert.equal(data.stages.length, stages, issue + " " + data.error);
      assert.equal(data.stages.at(-1).status, "failed");
      if (issue === "all" || issue === "linuxAll") {
        assert.match(data.error, /强制无头验证必须跳过原 14 项有头专项/);
      }
      count += stages * 2 - (issue === "absent" ? 1 : 0);
      assert.equal(order().length, count, issue);
      if (issue === "edit") assert.notEqual(data.before.sourceSha256, data.after.sourceSha256);
      if (issue === "linuxBudget") await rejectCut(host, target, data);
    }
  }));

test("预推示例只允许当前干净 HEAD，拒绝复用成功报告，模拟子进程失败时阻止预推", () =>
  fixture(async ({ push, scenario, head, work, repo, order, localGit, run, host }) => {
    scenario("partial");
    const ok = await push(head, ["origin", "invalid"]);
    assert.equal(ok.code, 0, ok.error);
    assert.deepEqual(order(), completed);
    const first = [...Deno.readDirSync(work)].find((item) =>
      item.isDirectory && item.name.startsWith("push-")
    );
    const file = join(work, first.name, "preflight.json");
    assert.equal(read(file).status, "partial");
    assert.equal(read(file).mode, "pre-push");
    assert.equal((await run("--review", file)).code, 0);
    await blocked(host, ["--review", file, acceptance]);
    scenario("fail");
    const bad = await push(head, ["--review", file]);
    assert.notEqual(bad.code, 0);
    const actual = order();
    assert.deepEqual(actual, [...completed, ...completed.slice(0, 4)]);
    assert.notEqual((await push("a".repeat(40))).code, 0);
    Deno.writeTextFileSync(join(repo, "dirty.txt"), "uncommitted");
    assert.notEqual((await push(head)).code, 0);
    assert.deepEqual(order(), actual);
    assert.equal(await localGit("remote"), "");
    assert.equal(read(file).status, "partial");
  }));

test("CI 对照与原生 ARM64 独立验证目标、镜像、宿主、内核、引擎和浏览器", () => {
  validateLinuxTarget(linuxRuntime(standard), standard);
  const invalidTranslation = linuxRuntime(standard);
  invalidTranslation.platform.translated = !invalidTranslation.platform.translated;
  assert.throws(() => validateLinuxTarget(invalidTranslation, standard));
  validateLinuxTarget(linuxRuntime(native), native);
  assert.throws(() => validateLinuxTarget(linuxRuntime(standard), native));
  assert.throws(() => validateLinuxTarget(linuxRuntime(native), standard));
  assert.throws(() => validateLinuxTarget(linuxRuntime("auto"), "auto"));
  for (
    const [key, field, wrong] of [
      ["platform", "platform", "linux/amd64"],
      ["platform", "engine", "linux/amd64"],
      ["platform", "translated", true],
      ["platform", "host", "darwin/x86_64"],
      ["platform", "hostKernelArch", "x86_64"],
      ["platform", "image", linuxRuntime(standard).platform.image],
      ["platform", "imageId", "unknown"],
      ["environment", "linuxTarget", standard],
      ["environment", "arch", "x86_64"],
      ["environment", "kernelArch", "x86_64"],
      ["environment", "deno", "2.9.4"],
      ["environment", "chrome", "Google Chrome for Testing " + browser],
      ["environment", "os", "debian"],
      ["environment", "release", "24.04"],
      ["environment", "display", "1920x1080x16"],
    ]
  ) {
    const invalid = linuxRuntime(native);
    invalid[key][field] = wrong;
    assert.throws(() => validateLinuxTarget(invalid, native), undefined, field);
  }
});

test("只允许显式手工原生对照，复核绑定原选项，示例预推拒绝 ARM 与未知值", () =>
  fixture(async ({ report, run, scenario, target, push, head, order }) => {
    target("auto");
    const unknown = report("unknown");
    assert.notEqual((await run("--report", unknown)).code, 0);
    assert.equal(read(unknown).stages.length, 0);
    assert.notEqual((await push(head)).code, 0);
    target(native);
    scenario("arm");
    const path = report("manual-arm");
    const result = await run("--report", path);
    assert.equal(read(join(dirname(path), "start.json")).linuxTarget, native);
    assert.equal(read(path).linuxTarget, native);
    assert.notEqual((await push(head)).code, 0);
    if (Deno.build.arch !== "aarch64") {
      assert.notEqual(result.code, 0);
      assert.equal(read(path).stages.length, 0);
      return;
    }
    assert.equal(result.code, 0, result.error);
    assert.equal(read(join(dirname(path), "linux/linux.json")).linuxTarget, native);
    target(standard);
    assert.equal((await run("--review", path)).code, 0);
    const saved = read(path);
    Deno.writeTextFileSync(path, JSON.stringify({ ...saved, linuxTarget: standard }));
    assert.notEqual((await run("--review", path)).code, 0);
    assert.deepEqual(order(), completed);
  }));

test("预检快照与 Linux 快照共用 isSourceFile 过滤，排除本机忽略目录和 AGENTS.md", () =>
  fixture(async ({ repo, report, run, scenario, localGit }) => {
    scenario("partial");
    Deno.writeTextFileSync(join(repo, "AGENTS.md"), "# 本机协作规则\n");
    Deno.mkdirSync(join(repo, "graphify-out"), { recursive: true });
    Deno.writeTextFileSync(join(repo, "graphify-out/graph.json"), "{}");
    const allFiles = (await localGit("ls-files", "-co", "--exclude-standard", "-z"))
      .split("\0").filter(Boolean);
    assert(allFiles.includes("AGENTS.md"));
    assert(allFiles.includes("graphify-out/graph.json"));
    const target = report("excluded-source-filter");
    const result = await run("--report", target);
    assert.equal(result.code, 0, result.error);
    const data = read(target);
    assert.equal(data.status, "partial");
    assert.equal(data.before.files, allFiles.filter(isSourceFile).length);
    assert.deepEqual(data.before, data.after);
    const linuxReport = read(join(dirname(target), "linux/linux.json"));
    assert.equal(linuxReport.source.files, data.before.files);
    assert.equal(linuxReport.source.sha256, data.before.sourceSha256);
    assert.equal((await run("--review", target)).code, 0);
  }));
