// 所有阶段均实际执行并记录状态；局部检查中的跳过项目不会写成通过。
import { groups as studioGroups } from "../../tests/e2e/studio/shared/plan.js";
import { changedE2e } from "./ci_scope.js";
import { requiredChecks, verifyScope } from "./ci_preflight.js";
import * as path from "@std/path";
import { buildArtifacts, commandOutput } from "../release/release_artifacts.js";
import puppeteer from "npm:puppeteer";
import { prepareLegacyRuntime } from "../../tests/e2e/helpers/legacy_runtime_fixture.js";
import { buildInputCanary } from "../../tests/e2e/helpers/build_runtime_canary.js";
import { compareRuntimePerformance, validateRuntimeBaselines } from "../perf/runtime_performance.js";

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../..");
Deno.chdir(root);
// 统一预检保留首次失败。单独运行时沿用原有的瞬时 CDP 断开处理。
const allowCdpRetry = Deno.env.get("BROWSER_TOOLBOX_VERIFY_NO_RETRY") !== "true";
let skipE2e = false;
let changedSince;
let requireFull = false;
let reportFile;
let storeZipOutput;
for (let index = 0; index < Deno.args.length; index++) {
  const arg = Deno.args[index];
  if (arg === "--skip-e2e") {
    skipE2e = true;
    continue;
  }
  if (arg === "--require-full") {
    requireFull = true;
    continue;
  }
  if (!["--report", "--store-zip-output", "--changed-since"].includes(arg)) {
    throw new Error(`未知参数：${arg}`);
  }
  const value = Deno.args[++index];
  if (!value || value.startsWith("--")) throw new Error(`${arg} 后必须提供路径`);
  if (arg === "--report") reportFile = path.resolve(value);
  else if (arg === "--changed-since") changedSince = value;
  else storeZipOutput = path.resolve(value);
}
if (storeZipOutput) requireFull = true;
if (Number(skipE2e) + Number(requireFull) + Number(Boolean(changedSince)) > 1) {
  throw new Error("强制全量、按改动验证、跳过 E2E 不能混用，商店包必须全量验证");
}
if (reportFile) await Deno.mkdir(path.dirname(reportFile), { recursive: true });
const reportPathWithSuffix = (suffix) => reportFile
  ? `${reportFile.endsWith(".json") ? reportFile.slice(0, -5) : reportFile}${suffix}.json`
  : "";
const pageCuaQueue = Deno.env.get("BROWSER_TOOLBOX_PAGE_CUA_LAUNCH_QUEUE") ??
  Deno.env.get("BROWSER_TOOLBOX_CUA_LAUNCH_QUEUE") ?? "";
const report = {
  commit: (await commandOutput("git", ["rev-parse", "HEAD"])).trim(),
  dirty: Boolean((await commandOutput("git", ["status", "--porcelain"])).trim()),
  startedAt: new Date().toISOString(),
  browser: null,
  status: "running",
  stages: [],
};
const selected = changedSince && !report.dirty ? await changedE2e(changedSince) : null;
report.scope = skipE2e ? "basic" : selected ? "targeted" : "full";
const excluded = "本次改动未涉及";
console.log(selected
  ? `按改动验证（${changedSince}）：${[...selected].join("、") || "仅基础阶段"}`
  : skipE2e ? "仅基础阶段" : changedSince ? "无法安全缩小范围，执行全量无头验证" : "全量无头验证");
const executable = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
const headedOnlyScripts = new Set([
  "tests/e2e/canary/e2e_vomnibar_canary.js",
  "tests/e2e/canary/e2e_marks_canary.js",
  "tests/e2e/canary/e2e_ui_canary.js",
  "tests/e2e/canary/e2e_help_canary.js",
  "tests/e2e/canary/e2e_settings_canary.js",
  "tests/e2e/canary/e2e_new_tab_canary.js",
]);
class HeadedTestSkipped extends Error {}

// 仅匹配明确的 Puppeteer/CDP 瞬时通道断开错误，绝不掩盖业务断言或性能预算失败。
const transientCdpErrorPattern =
  /FrameManager\.#onClientDisconnect|Navigating frame was detached|Protocol error \([^)]+\): (?:Target|Session) closed/;

let currentStageMeta = null;

async function stage(name, action) {
  console.log(`\n验证阶段：${name}`);
  const start = performance.now();
  currentStageMeta = {};
  try {
    await action();
    report.stages.push({
      name,
      status: "passed",
      durationMs: Math.round(performance.now() - start),
      ...currentStageMeta,
    });
  } catch (error) {
    if (error instanceof HeadedTestSkipped) {
      console.log(`${name} 跳过：${error.message}`);
      report.stages.push({ name, status: "skipped", reason: error.message });
      return;
    }
    console.error(`${name} 失败：${error.message}`);
    report.stages.push({
      name,
      status: "failed",
      durationMs: Math.round(performance.now() - start),
      ...currentStageMeta,
      error: error.message,
    });
  } finally {
    currentStageMeta = null;
  }
}

async function runOnce(args, env = {}, timeoutMs = 600000, captureStderr = false) {
  const child = new Deno.Command(Deno.execPath(), {
    args,
    cwd: root,
    env: {
      PUPPETEER_EXECUTABLE_PATH: executable,
      BROWSER_TOOLBOX_RUNTIME_BASELINE_REPORT: "",
      BROWSER_TOOLBOX_RUNTIME_BASELINE_REPORTS: "",
      ...env,
    },
    stdout: "inherit",
    stderr: captureStderr ? "piped" : "inherit",
  }).spawn();
  let stderrTail = "";
  const drainStderr = captureStderr
    ? (async () => {
      const reader = child.stderr.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          await Deno.stderr.write(value);
          stderrTail = (stderrTail + decoder.decode(value, { stream: true })).slice(-8192);
        }
      } catch (_) { /* 子进程退出时关闭管道。 */ }
    })()
    : Promise.resolve();
  let timedOut = false;
  let forceTimer;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGTERM");
    } catch (_) { /* 子进程可能已自行结束。 */ }
    forceTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch (_) { /* 子进程已经退出。 */ }
    }, 5000);
  }, timeoutMs);
  const status = await child.status.finally(() => {
    clearTimeout(timer);
    clearTimeout(forceTimer);
  });
  await drainStderr;
  if (timedOut) throw new Error(`阶段超过 ${timeoutMs / 1000} 秒，已停止子进程：${args.join(" ")}`);
  return { status, stderrTail };
}

async function run(args, env = {}, timeoutMs = 600000) {
  const headedScript = args.find((argument) => headedOnlyScripts.has(argument));
  if (headedScript && Deno.env.get("BROWSER_TOOLBOX_ALLOW_HEADED_TESTS") !== "true") {
    throw new HeadedTestSkipped(`按用户要求不启动有头专项：${headedScript}`);
  }
  const isE2eScript = args.some((argument) => /^tests\/e2e\/(?:core|canary|studio)\/e2e_.*\.js$/.test(argument));
  const canRetry = allowCdpRetry && isE2eScript;
  for (let attempt = 0; attempt < (canRetry ? 2 : 1); attempt++) {
    const { status, stderrTail } = await runOnce(args, env, timeoutMs, isE2eScript);
    if (status.success) return;
    const matched = canRetry && attempt === 0 && transientCdpErrorPattern.exec(stderrTail);
    if (matched) {
      console.warn(`检测到瞬时 CDP 断开（${matched[0]}），自动重试一次：${args.join(" ")}`);
      if (currentStageMeta) {
        currentStageMeta.retries = 1;
        currentStageMeta.retryReason = matched[0];
      }
      continue;
    }
    throw new Error(`deno ${args.join(" ")} 退出码 ${status.code}`);
  }
}

await stage("浏览器环境", async () => {
  report.browser = { executable, version: (await commandOutput(executable, ["--version"])).trim() };
  console.log(report.browser.version);
});
for (
  const [name, args] of [
    ["单元测试", ["run", "-A", "make.js", "test-unit"]],
    ["DOM 测试", ["run", "-A", "make.js", "test-dom"]],
    ["BrowserToolbox 适配测试", ["test", "-A", "tests/browser_toolbox/"]],
    ["构建归档测试", ["test", "-A", "tests/build_tests/"]],
    ["本地化一致性", ["run", "--allow-read", "scripts/release/sync_i18n.js", "--check"]],
    ["静态发布审计", ["run", "-A", "scripts/release/build_release.js"]],
    ["性能回归", ["run", "-A", "scripts/perf/benchmark_browser_toolbox.js"]],
  ]
) {
  await stage(name, () => run(args));
}

const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-verify-" });
const runtimeGroups = new Map();
const runtimeProfiles = new Set();
let runtimeEvidenceDir;
let legacyRuntimePromise;

function registerRuntimeProfile(profile) {
  if (typeof profile !== "string" || !path.isAbsolute(profile) ||
    runtimeProfiles.has(path.normalize(profile))) {
    throw new Error("运行时采样缺少独立 profile 或复用了本轮 profile");
  }
  runtimeProfiles.add(path.normalize(profile));
}

async function sampleRuntimeBaseline(legacyPath, output, timeoutMs) {
  const args = ["run", "-A", "tests/e2e/core/e2e_runtime_host.js"];
  const { status } = await runOnce(args, {
    BROWSER_TOOLBOX_E2E_EXTENSION_PATH: legacyPath,
    BROWSER_TOOLBOX_E2E_HEADLESS: "true",
    BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
    BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
    BROWSER_TOOLBOX_RUNTIME_KEEP_OPEN: "false",
    BROWSER_TOOLBOX_RUNTIME_BASELINE: "true",
    BROWSER_TOOLBOX_RUNTIME_CANARY: "false",
    BROWSER_TOOLBOX_RUNTIME_PLAN_VERSION: "",
    BROWSER_TOOLBOX_RUNTIME_TRACE: "false",
    BROWSER_TOOLBOX_RUNTIME_EVIDENCE_DIR: "",
    BROWSER_TOOLBOX_RUNTIME_REPORT: output,
  }, timeoutMs);
  if (!status.success) throw new Error(`冻结运行时采样退出码 ${status.code}：${output}`);
  const sample = JSON.parse(await Deno.readTextFile(output));
  if (sample.status !== "passed" || sample.baseline !== true || sample.canary !== false ||
    sample.extensionPath !== legacyPath) {
    throw new Error(`冻结运行时报告身份不符：${output}`);
  }
  registerRuntimeProfile(sample.profile);
  return sample;
}

async function runtimeBaselineGroup(group, timeoutMs) {
  let state = runtimeGroups.get(group);
  if (!state) {
    runtimeEvidenceDir ??= await Deno.makeTempDir({
      dir: reportFile ? path.dirname(reportFile) : temporary,
      prefix: "browser-toolbox-runtime-",
    });
    const paths = [
      path.join(runtimeEvidenceDir, `baseline-${group}-1.json`),
      path.join(runtimeEvidenceDir, `baseline-${group}-2.json`),
      path.join(runtimeEvidenceDir, `baseline-${group}-3.json`),
    ];
    state = { group, paths, status: "running" };
    runtimeGroups.set(group, state);
    console.log(`运行时基线组：${JSON.stringify({ group, paths })}`);
    const start = performance.now();
    try {
      legacyRuntimePromise ??= prepareLegacyRuntime(root, temporary);
      const legacyPath = await legacyRuntimePromise;
      // 三次采样串行执行；任一次失败后该组不再采样或运行候选。
      const first = await sampleRuntimeBaseline(legacyPath, paths[0], timeoutMs);
      const second = await sampleRuntimeBaseline(legacyPath, paths[1], timeoutMs);
      const third = await sampleRuntimeBaseline(legacyPath, paths[2], timeoutMs);
      state.samples = [first, second, third];
      validateRuntimeBaselines(state.samples);
      state.status = "passed";
    } catch (error) {
      state.status = "failed";
      state.error = error.message;
    }
    (report.runtimeBaselineGroups ??= []).push({
      group,
      paths,
      status: state.status,
      ...(state.error ? { error: state.error } : {}),
    });
    report.stages.push({
      name: `冻结旧运行时性能基线（${group}）`,
      status: state.status,
      durationMs: Math.round(performance.now() - start),
      group,
      paths,
      ...(state.error ? { error: state.error } : {}),
    });
  }
  if (currentStageMeta) currentStageMeta.runtimeBaseline = { group, paths: state.paths };
  if (state.status !== "passed") throw new Error(`运行时基线组 ${group} 失败：${state.error}`);
  return state;
}

// 同组构建就绪后连续串行采样，避免在冻结基线和后两个方案之间穿插其他浏览器专项。
async function runRuntimeGroup(plans) {
  for (const [plan, label, extensionPath] of plans) {
    const name = plan === 1 ? label : `${label} 运行时与冻结性能`;
    if (!extensionPath) {
      const reason = plan !== 1 ? `${label} 未构建`
        : skipE2e ? "用户指定 --skip-e2e" : "浏览器或产物准备失败";
      report.stages.push({ name, status: "skipped", reason });
      continue;
    }
    await stage(name, () => runRuntime(plan, extensionPath));
  }
}

async function runRuntime(plan, extensionPath) {
  const args = ["run", "-A", "tests/e2e/core/e2e_runtime_host.js"];
  const timeoutMs = 600000;
  const canary = plan !== 1;
  if (!Number.isInteger(plan) || plan < 1 || plan > 9) throw new Error("运行时方案编号无效");
  const group = plan <= 3 ? "1-3" : plan <= 6 ? "4-6" : "7-9";
  const state = await runtimeBaselineGroup(group, timeoutMs);
  let output = path.join(runtimeEvidenceDir, `plan-${plan}-runtime.json`);
  if (currentStageMeta) currentStageMeta.runtimeReport = output;
  console.log(`运行时方案 ${plan} 报告：${output}`);
  const runtimeEnv = {
    BROWSER_TOOLBOX_E2E_EXTENSION_PATH: extensionPath,
    BROWSER_TOOLBOX_E2E_HEADLESS: "true",
    BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
    BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
    BROWSER_TOOLBOX_RUNTIME_BASELINE: "false",
    BROWSER_TOOLBOX_RUNTIME_CANARY: canary ? "true" : "false",
    BROWSER_TOOLBOX_RUNTIME_PLAN_VERSION: String(plan),
    BROWSER_TOOLBOX_RUNTIME_KEEP_OPEN: "false",
    BROWSER_TOOLBOX_RUNTIME_TRACE: "false",
    BROWSER_TOOLBOX_RUNTIME_EVIDENCE_DIR: "",
    BROWSER_TOOLBOX_RUNTIME_BASELINE_REPORT: "",
    BROWSER_TOOLBOX_RUNTIME_BASELINE_REPORTS: JSON.stringify({ group, paths: state.paths }),
    BROWSER_TOOLBOX_RUNTIME_REPORT: output,
  };
  let result = await runOnce(args, runtimeEnv, timeoutMs, true);
  if (!result.status.success) {
    const matched = allowCdpRetry && transientCdpErrorPattern.exec(result.stderrTail);
    let failedReport;
    if (matched) {
      try {
        failedReport = JSON.parse(await Deno.readTextFile(output));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    const failedBudget = failedReport?.performance?.absoluteBudgetPassed === false ||
      failedReport?.performance?.relativeBudgetPassed === false ||
      failedReport?.error === "行为检查通过，但冻结性能或内存预算未通过";
    const reportedCdpFailure = !failedReport || failedReport.status === "passed" ||
      transientCdpErrorPattern.test(failedReport.error || "");
    if (matched && reportedCdpFailure && !failedBudget) {
      if (failedReport?.profile) registerRuntimeProfile(failedReport.profile);
      console.warn(`检测到瞬时 CDP 断开（${matched[0]}），自动重试一次：${args.join(" ")}`);
      if (currentStageMeta) {
        currentStageMeta.retries = 1;
        currentStageMeta.retryReason = matched[0];
        currentStageMeta.runtimeFirstAttemptReport = output;
      }
      output = path.join(runtimeEvidenceDir, `plan-${plan}-runtime-retry.json`);
      if (currentStageMeta) currentStageMeta.runtimeReport = output;
      result = await runOnce(args, { ...runtimeEnv, BROWSER_TOOLBOX_RUNTIME_REPORT: output }, timeoutMs, true);
    }
  }
  if (!result.status.success) throw new Error(`运行时方案 ${plan} 退出码 ${result.status.code}`);
  const candidate = JSON.parse(await Deno.readTextFile(output));
  const comparisons = candidate.performance?.relativeComparisons;
  const used = candidate.performance?.baselineComparison;
  if (candidate.status !== "passed" || candidate.baseline !== false || candidate.canary !== canary ||
    candidate.extensionPath !== extensionPath ||
    candidate.performance?.relativeBudgetPassed !== true || used?.group !== group ||
    JSON.stringify(used?.paths) !== JSON.stringify(state.paths)) {
    throw new Error(`运行时方案 ${plan} 未完成分组相对比较`);
  }
  registerRuntimeProfile(candidate.profile);
  const expected = compareRuntimePerformance(candidate, state.samples);
  if (!Array.isArray(comparisons) || comparisons.length !== expected.length ||
    !expected.every((item, index) => {
      const actual = comparisons[index];
      return item.passed && actual?.name === item.name && actual.current === item.current &&
        actual.previous === item.previous && actual.regressionPercent === item.regressionPercent &&
        actual.passed === item.passed &&
        JSON.stringify(actual.baselineValues) === JSON.stringify(item.baselineValues);
    })) {
    throw new Error(`运行时方案 ${plan} 的比较结果与本组基线不一致`);
  }
}

async function runCanaries(defaultExtension) {
  let inputCanary;
  if (defaultExtension) {
    await stage("输入 Canary 隔离构建", async () => {
      inputCanary = await buildInputCanary(root, path.join(temporary, "browser-toolbox"));
      report.inputCanary = inputCanary;
    });
  } else {report.stages.push({
      name: "输入 Canary 隔离构建",
      status: "skipped",
      reason: "浏览器/E2E 或产物未就绪",
    });}
  for (
    const [name, script, suffix] of [
      ["输入 Canary 旧新真实按键对照", "tests/e2e/canary/e2e_input_canary.js", "-input-canary"],
      ["输入 Canary 命令与文档恢复", "tests/e2e/core/e2e_command_runtime.js", "-canary-command-runtime"],
    ]
  ) {
    if (!inputCanary) report.stages.push({ name, status: "skipped", reason: "输入 Canary 未构建" });
    else {await stage(name, () =>
        run(["run", "-A", script], {
          BROWSER_TOOLBOX_E2E_EXTENSION_PATH: inputCanary.extensionPath,
          BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
          BROWSER_TOOLBOX_E2E_HEADLESS: "true",
          BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
          BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
          BROWSER_TOOLBOX_INPUT_REPORT: reportPathWithSuffix(suffix),
          BROWSER_TOOLBOX_COMMAND_RUNTIME_REPORT: reportPathWithSuffix(suffix),
        }));}
  }
  let findCanary;
  if (inputCanary) {
    await stage("查找 Canary 隔离构建", async () => {
      findCanary = await buildInputCanary(root, path.join(temporary, "browser-toolbox"), {
        find: true,
      });
      report.findCanary = findCanary;
    });
  } else {report.stages.push({
      name: "查找 Canary 隔离构建",
      status: "skipped",
      reason: "输入依赖组或产物未就绪",
    });}
  await runRuntimeGroup([
    [1, "运行时适配 E2E 与性能", defaultExtension],
    [2, "输入 Canary", inputCanary?.extensionPath],
    [3, "查找 Canary", findCanary?.extensionPath],
  ]);
  for (
    const [name, script, suffix] of [
      ["查找 Canary 旧新 HUD 和输入对照", "tests/e2e/canary/e2e_find_canary.js", "-find-canary"],
      ["查找 Canary 完整输入依赖组对照", "tests/e2e/canary/e2e_input_canary.js", "-find-input"],
      [
        "查找 Canary 命令、无痕历史与文档恢复",
        "tests/e2e/core/e2e_command_runtime.js",
        "-find-command-runtime",
      ],
    ]
  ) {
    if (!findCanary) report.stages.push({ name, status: "skipped", reason: "查找 Canary 未构建" });
    else {await stage(name, () =>
        run(["run", "-A", script], {
          BROWSER_TOOLBOX_E2E_EXTENSION_PATH: findCanary.extensionPath,
          BROWSER_TOOLBOX_FIND_COMPAT_PATH: inputCanary.extensionPath,
          BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
          BROWSER_TOOLBOX_INPUT_PLAN_VERSION: "3",
          BROWSER_TOOLBOX_FIND_KEEP_OPEN: "false",
          BROWSER_TOOLBOX_E2E_HEADLESS: "true",
          BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
          BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
          BROWSER_TOOLBOX_FIND_REPORT: reportPathWithSuffix(suffix),
          BROWSER_TOOLBOX_INPUT_REPORT: reportPathWithSuffix(suffix),
          BROWSER_TOOLBOX_COMMAND_RUNTIME_REPORT: reportPathWithSuffix(suffix),
        }));}
  }
  let visualCanary;
  if (findCanary) {
    await stage("选择 Canary 隔离构建", async () => {
      visualCanary = await buildInputCanary(root, path.join(temporary, "browser-toolbox"), {
        visual: true,
      });
      report.visualCanary = visualCanary;
    });
  } else {report.stages.push({
      name: "选择 Canary 隔离构建",
      status: "skipped",
      reason: "查找依赖组或产物未就绪",
    });}
  for (
    const [name, script, suffix] of [
      ["选择 Canary 旧新原生选区与复制对照", "tests/e2e/canary/e2e_visual_canary.js", "-visual-canary"],
      ["选择 Canary 完整 Find 依赖组对照", "tests/e2e/canary/e2e_find_canary.js", "-visual-find"],
      ["选择 Canary 完整输入依赖组对照", "tests/e2e/canary/e2e_input_canary.js", "-visual-input"],
      [
        "选择 Canary 命令与原生文档恢复",
        "tests/e2e/core/e2e_command_runtime.js",
        "-visual-command-runtime",
      ],
    ]
  ) {
    if (!visualCanary) {
      report.stages.push({ name, status: "skipped", reason: "选择 Canary 未构建" });
    } else {await stage(name, () =>
        run(["run", "-A", script], {
          BROWSER_TOOLBOX_E2E_EXTENSION_PATH: visualCanary.extensionPath,
          BROWSER_TOOLBOX_VISUAL_COMPAT_PATH: findCanary.extensionPath,
          BROWSER_TOOLBOX_FIND_COMPAT_PATH: inputCanary.extensionPath,
          BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
          BROWSER_TOOLBOX_INPUT_PLAN_VERSION: "4",
          BROWSER_TOOLBOX_FIND_PLAN_VERSION: "4",
          BROWSER_TOOLBOX_VISUAL_KEEP_OPEN: "false",
          BROWSER_TOOLBOX_FIND_KEEP_OPEN: "false",
          BROWSER_TOOLBOX_E2E_HEADLESS: "true",
          BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
          BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
          ...Object.fromEntries(
            ["VISUAL", "FIND", "INPUT", "COMMAND_RUNTIME"].map((kind) => [
              `BROWSER_TOOLBOX_${kind}_REPORT`,
              reportPathWithSuffix(suffix),
            ]),
          ),
        }));}
  }
  let hintsCanary;
  if (visualCanary) {
    await stage("提示 Canary 隔离构建", async () => {
      hintsCanary = await buildInputCanary(root, path.join(temporary, "browser-toolbox"), { hints: true });
      report.hintsCanary = hintsCanary;
    });
  } else {
    report.stages.push({ name: "提示 Canary 隔离构建", status: "skipped", reason: "选择依赖组或产物未就绪" });
  }
  for (const [name, script, suffix] of [
    ["提示 Canary 冻结旧新原生提示对照", "tests/e2e/canary/e2e_hints_canary.js", "-hints-canary"],
    ["提示 Canary 完整选择依赖组对照", "tests/e2e/canary/e2e_visual_canary.js", "-hints-visual"],
    ["提示 Canary 完整 Find 依赖组对照", "tests/e2e/canary/e2e_find_canary.js", "-hints-find"],
    ["提示 Canary 完整输入依赖组对照", "tests/e2e/canary/e2e_input_canary.js", "-hints-input"],
    ["提示 Canary 命令与原生文档恢复", "tests/e2e/core/e2e_command_runtime.js", "-hints-command-runtime"],
  ]) {
    if (!hintsCanary) report.stages.push({ name, status: "skipped", reason: "提示 Canary 未构建" });
    else await stage(name, () => run(["run", "-A", script], {
      BROWSER_TOOLBOX_E2E_EXTENSION_PATH: hintsCanary.extensionPath,
      BROWSER_TOOLBOX_HINTS_COMPAT_PATH: visualCanary.extensionPath,
      BROWSER_TOOLBOX_VISUAL_COMPAT_PATH: findCanary.extensionPath,
      BROWSER_TOOLBOX_FIND_COMPAT_PATH: inputCanary.extensionPath,
      BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
      BROWSER_TOOLBOX_INPUT_PLAN_VERSION: "5",
      BROWSER_TOOLBOX_FIND_PLAN_VERSION: "5",
      BROWSER_TOOLBOX_VISUAL_PLAN_VERSION: "5",
      BROWSER_TOOLBOX_HINTS_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_VISUAL_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_FIND_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_E2E_HEADLESS: "true",
      BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
      BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
      ...Object.fromEntries(["HINTS", "VISUAL", "FIND", "INPUT", "COMMAND_RUNTIME"].map((kind) => [
        `BROWSER_TOOLBOX_${kind}_REPORT`, reportPathWithSuffix(suffix),
      ])),
    }));
  }
  let vomnibarCanary;
  if (hintsCanary) {
    await stage("导航与补全 Canary 隔离构建", async () => {
      vomnibarCanary = await buildInputCanary(root, path.join(temporary, "browser-toolbox"), {
        vomnibar: true,
      });
      report.vomnibarCanary = vomnibarCanary;
      report.vomnibarCompatPath = Deno.env.get("BROWSER_TOOLBOX_VOMNIBAR_COMPAT_PATH") ||
        hintsCanary.extensionPath;
    });
  } else {
    report.stages.push({
      name: "导航与补全 Canary 隔离构建", status: "skipped", reason: "提示依赖组或产物未就绪",
    });
  }
  await runRuntimeGroup([
    [4, "选择 Canary", visualCanary?.extensionPath],
    [5, "提示 Canary", hintsCanary?.extensionPath],
    [6, "导航与补全 Canary", vomnibarCanary?.extensionPath],
  ]);
  for (const [name, script, suffix] of [
    ["导航与补全 Canary 冻结旧新原生对照", "tests/e2e/canary/e2e_vomnibar_canary.js", "-vomnibar-canary"],
    ["导航与补全 Canary 完整提示依赖组对照", "tests/e2e/canary/e2e_hints_canary.js", "-vomnibar-hints"],
    ["导航与补全 Canary 完整选择依赖组对照", "tests/e2e/canary/e2e_visual_canary.js", "-vomnibar-visual"],
    ["导航与补全 Canary 完整 Find 依赖组对照", "tests/e2e/canary/e2e_find_canary.js", "-vomnibar-find"],
    ["导航与补全 Canary 完整输入依赖组对照", "tests/e2e/canary/e2e_input_canary.js", "-vomnibar-input"],
    ["导航与补全 Canary 命令与原生文档恢复", "tests/e2e/core/e2e_command_runtime.js", "-vomnibar-command-runtime"],
  ]) {
    if (!vomnibarCanary) report.stages.push({ name, status: "skipped", reason: "导航与补全 Canary 未构建" });
    else await stage(name, () => run(["run", "-A", script], {
      BROWSER_TOOLBOX_E2E_EXTENSION_PATH: vomnibarCanary.extensionPath,
      BROWSER_TOOLBOX_VOMNIBAR_COMPAT_PATH: report.vomnibarCompatPath,
      BROWSER_TOOLBOX_HINTS_COMPAT_PATH: visualCanary.extensionPath,
      BROWSER_TOOLBOX_VISUAL_COMPAT_PATH: findCanary.extensionPath,
      BROWSER_TOOLBOX_FIND_COMPAT_PATH: inputCanary.extensionPath,
      BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
      BROWSER_TOOLBOX_INPUT_PLAN_VERSION: "6",
      BROWSER_TOOLBOX_FIND_PLAN_VERSION: "6",
      BROWSER_TOOLBOX_VISUAL_PLAN_VERSION: "6",
      BROWSER_TOOLBOX_HINTS_PLAN_VERSION: "6",
      BROWSER_TOOLBOX_VOMNIBAR_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_HINTS_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_VISUAL_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_FIND_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_INPUT_KEEP_OPEN: "false",
      BROWSER_TOOLBOX_E2E_HEADLESS: "true",
      BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
      BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
      ...Object.fromEntries(["VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT", "COMMAND_RUNTIME"].map((kind) => [
        `BROWSER_TOOLBOX_${kind}_REPORT`, reportPathWithSuffix(suffix),
      ])),
    }));
  }
  let marksCanary;
  if (vomnibarCanary) {
    await stage("标记 Canary 隔离构建", async () => {
      marksCanary = await buildInputCanary(root, path.join(temporary, "browser-toolbox"), { marks: true });
      report.marksCanary = marksCanary;
      report.marksCompatPath = Deno.env.get("BROWSER_TOOLBOX_MARKS_COMPAT_PATH") || vomnibarCanary.extensionPath;
    });
  } else report.stages.push({ name: "标记 Canary 隔离构建", status: "skipped", reason: "导航依赖组或产物未就绪" });
  for (const [name, script, suffix] of [
    ["标记 Canary 冻结旧新原生对照", "tests/e2e/canary/e2e_marks_canary.js", "-marks-canary"],
    ["标记 Canary 完整导航与完成器依赖组对照", "tests/e2e/canary/e2e_vomnibar_canary.js", "-marks-vomnibar"],
    ["标记 Canary 完整提示依赖组对照", "tests/e2e/canary/e2e_hints_canary.js", "-marks-hints"],
    ["标记 Canary 完整选择依赖组对照", "tests/e2e/canary/e2e_visual_canary.js", "-marks-visual"],
    ["标记 Canary 完整 Find 依赖组对照", "tests/e2e/canary/e2e_find_canary.js", "-marks-find"],
    ["标记 Canary 完整输入依赖组对照", "tests/e2e/canary/e2e_input_canary.js", "-marks-input"],
    ["标记 Canary 命令与原生文档恢复", "tests/e2e/core/e2e_command_runtime.js", "-marks-command-runtime"],
  ]) {
    if (!marksCanary) report.stages.push({ name, status: "skipped", reason: "标记 Canary 未构建" });
    else await stage(name, () => run(["run", "-A", script], {
      BROWSER_TOOLBOX_E2E_EXTENSION_PATH: marksCanary.extensionPath,
      BROWSER_TOOLBOX_MARKS_COMPAT_PATH: report.marksCompatPath,
      BROWSER_TOOLBOX_VOMNIBAR_COMPAT_PATH: report.vomnibarCompatPath,
      BROWSER_TOOLBOX_HINTS_COMPAT_PATH: visualCanary.extensionPath,
      BROWSER_TOOLBOX_VISUAL_COMPAT_PATH: findCanary.extensionPath,
      BROWSER_TOOLBOX_FIND_COMPAT_PATH: inputCanary.extensionPath,
      BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
      ...Object.fromEntries(["VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT"].map((kind) =>
        [`BROWSER_TOOLBOX_${kind}_PLAN_VERSION`, "7"])),
      ...Object.fromEntries(["MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT"].map((kind) =>
        [`BROWSER_TOOLBOX_${kind}_KEEP_OPEN`, "false"])),
      BROWSER_TOOLBOX_E2E_HEADLESS: "true",
      BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
      BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
      ...Object.fromEntries(["MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT", "COMMAND_RUNTIME"].map((kind) =>
        [`BROWSER_TOOLBOX_${kind}_REPORT`, reportPathWithSuffix(suffix)])),
    }));
  }
  let uiCanary;
  if (marksCanary) {
    await stage("共享 UI Canary 隔离构建", async () => {
      uiCanary = await buildInputCanary(root, path.join(temporary, "browser-toolbox"), { ui: true });
      report.uiCanary = uiCanary;
      report.uiCompatPath = Deno.env.get("BROWSER_TOOLBOX_UI_COMPAT_PATH") || marksCanary.extensionPath;
    });
  } else {
    report.stages.push({ name: "共享 UI Canary 隔离构建", status: "skipped", reason: "标记依赖组或产物未就绪" });
  }
  for (const [name, script, suffix] of [
    ["共享 UI Canary 组件、HUD、消息会话与框架焦点", "tests/e2e/canary/e2e_ui_canary.js", "-ui-canary"],
    ["共享 UI Canary 完整标记依赖组对照", "tests/e2e/canary/e2e_marks_canary.js", "-ui-marks"],
    ["共享 UI Canary 完整导航与完成器依赖组对照", "tests/e2e/canary/e2e_vomnibar_canary.js", "-ui-vomnibar"],
    ["共享 UI Canary 完整提示依赖组对照", "tests/e2e/canary/e2e_hints_canary.js", "-ui-hints"],
    ["共享 UI Canary 完整选择依赖组对照", "tests/e2e/canary/e2e_visual_canary.js", "-ui-visual"],
    ["共享 UI Canary 完整 Find 依赖组对照", "tests/e2e/canary/e2e_find_canary.js", "-ui-find"],
    ["共享 UI Canary 完整输入依赖组对照", "tests/e2e/canary/e2e_input_canary.js", "-ui-input"],
    ["共享 UI Canary 命令与原生文档恢复", "tests/e2e/core/e2e_command_runtime.js", "-ui-command-runtime"],
  ]) {
    if (!uiCanary) report.stages.push({ name, status: "skipped", reason: "共享 UI Canary 未构建" });
    else await stage(name, () => run(["run", "-A", script], {
      BROWSER_TOOLBOX_E2E_EXTENSION_PATH: uiCanary.extensionPath,
      BROWSER_TOOLBOX_UI_COMPAT_PATH: report.uiCompatPath,
      ...(suffix === "-ui-canary" ? { BROWSER_TOOLBOX_CUA_LAUNCH_QUEUE: pageCuaQueue } : {}),
      // 完整门禁必须运行旧新两组，不继承单组外部连接的调试参数。
      BROWSER_TOOLBOX_UI_GROUP: "both",
      BROWSER_TOOLBOX_UI_BROWSER_URL: "",
      BROWSER_TOOLBOX_UI_PREPARATION_REPORT: "",
      BROWSER_TOOLBOX_UI_FOCUS_HANDSHAKE_DIR: "",
      BROWSER_TOOLBOX_MARKS_COMPAT_PATH: report.marksCompatPath,
      BROWSER_TOOLBOX_VOMNIBAR_COMPAT_PATH: report.vomnibarCompatPath,
      BROWSER_TOOLBOX_HINTS_COMPAT_PATH: visualCanary.extensionPath,
      BROWSER_TOOLBOX_VISUAL_COMPAT_PATH: findCanary.extensionPath,
      BROWSER_TOOLBOX_FIND_COMPAT_PATH: inputCanary.extensionPath,
      BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
      ...Object.fromEntries(["MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT"].map((kind) =>
        [`BROWSER_TOOLBOX_${kind}_PLAN_VERSION`, "8"])),
      ...Object.fromEntries(["UI", "MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT"].map((kind) =>
        [`BROWSER_TOOLBOX_${kind}_KEEP_OPEN`, "false"])),
      BROWSER_TOOLBOX_E2E_HEADLESS: "true",
      BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
      BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
      ...Object.fromEntries(["UI", "MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT", "COMMAND_RUNTIME"].map((kind) =>
        [`BROWSER_TOOLBOX_${kind}_REPORT`, reportPathWithSuffix(suffix)])),
    }));
  }
  if (uiCanary) await stage("帮助页独立控制器与旧新键盘页面对照", () => run([
    "run", "-A", "tests/e2e/canary/e2e_help_canary.js",
  ], {
    BROWSER_TOOLBOX_E2E_EXTENSION_PATH: uiCanary.extensionPath,
    BROWSER_TOOLBOX_HELP_COMPAT_PATH: report.uiCompatPath,
    BROWSER_TOOLBOX_CUA_LAUNCH_QUEUE: pageCuaQueue,
    BROWSER_TOOLBOX_HELP_COMPAT_PLAN_VERSION: "7",
    BROWSER_TOOLBOX_HELP_REPORT: reportPathWithSuffix("-help-canary"),
  }));
  else report.stages.push({ name: "帮助页独立控制器与旧新键盘页面对照", status: "skipped", reason: "共享 UI Canary 未构建" });
  const settingsStage = "设置、Vimium 备份与附属说明旧新回退对照";
  if (uiCanary) {
    await stage(settingsStage, async () => {
      const source = path.join(temporary, "browser-toolbox");
      const settings = await buildInputCanary(root, source, { settings: true });
      try {
        await run(["run", "-A", "tests/e2e/canary/e2e_settings_canary.js"], {
          BROWSER_TOOLBOX_E2E_EXTENSION_PATH: settings.extensionPath,
          BROWSER_TOOLBOX_CUA_LAUNCH_QUEUE:
            Deno.env.get("BROWSER_TOOLBOX_SETTINGS_CUA_LAUNCH_QUEUE") ?? pageCuaQueue,
          BROWSER_TOOLBOX_SETTINGS_COMPAT_PATH:
            Deno.env.get("BROWSER_TOOLBOX_SETTINGS_COMPAT_PATH") || uiCanary.extensionPath,
          BROWSER_TOOLBOX_SETTINGS_REPORT: reportPathWithSuffix("-settings-canary"),
        });
      } finally {
        await Deno.remove(path.dirname(settings.extensionPath), { recursive: true });
      }
    });
  } else report.stages.push({ name: settingsStage, status: "skipped", reason: "共享 UI Canary 未构建" });
  const pagesBuildStage = "方案 9 页面与新标签整组隔离构建";
  let pagesCanary, pagesCompatPath, builtPagesCompat;
  if (uiCanary) {
    await stage(pagesBuildStage, async () => {
      const source = path.join(temporary, "browser-toolbox");
      const pages = await buildInputCanary(root, source, { pages: true });
      report.pagesCanary = pages;
      pagesCompatPath = Deno.env.get("BROWSER_TOOLBOX_PAGES_COMPAT_PATH");
      if (!pagesCompatPath) {
        builtPagesCompat = await buildInputCanary(root, source, { settings: true });
        pagesCompatPath = builtPagesCompat.extensionPath;
      }
      report.pagesCompatPath = pagesCompatPath;
      report.pagesCompatSource = builtPagesCompat ? "本轮方案 8 对照构建" : "外部冻结对照";
      pagesCanary = pages;
    });
  } else report.stages.push({ name: pagesBuildStage, status: "skipped", reason: "方案 8 构建未就绪" });
  const pagesOutput = reportPathWithSuffix;
  await runRuntimeGroup([
    [7, "标记 Canary", marksCanary?.extensionPath],
    [8, "共享 UI Canary", uiCanary?.extensionPath],
    [9, "方案 9", pagesCanary?.extensionPath],
  ]);
  for (const [name, script, suffix] of [
    ["方案 9 新标签、自动 Vomnibar、启动与维护回退", "tests/e2e/canary/e2e_new_tab_canary.js", "-pages-new-tab"],
    ["方案 9 帮助冻结对照与回退", "tests/e2e/canary/e2e_help_canary.js", "-pages-help"],
    ["方案 9 设置、旧 JSON、附属说明与同 ID 回退", "tests/e2e/canary/e2e_settings_canary.js", "-pages-settings"],
    ["方案 9 完整共享 UI 依赖组", "tests/e2e/canary/e2e_ui_canary.js", "-pages-ui"],
    ["方案 9 完整标记依赖组", "tests/e2e/canary/e2e_marks_canary.js", "-pages-marks"],
    ["方案 9 完整导航与完成器依赖组", "tests/e2e/canary/e2e_vomnibar_canary.js", "-pages-vomnibar"],
    ["方案 9 完整提示依赖组", "tests/e2e/canary/e2e_hints_canary.js", "-pages-hints"],
    ["方案 9 完整选择依赖组", "tests/e2e/canary/e2e_visual_canary.js", "-pages-visual"],
    ["方案 9 完整 Find 依赖组", "tests/e2e/canary/e2e_find_canary.js", "-pages-find"],
    ["方案 9 完整输入依赖组", "tests/e2e/canary/e2e_input_canary.js", "-pages-input"],
    ["方案 9 命令与原生文档恢复", "tests/e2e/core/e2e_command_runtime.js", "-pages-command-runtime"],
  ]) {
    if (!pagesCanary) report.stages.push({ name, status: "skipped", reason: "方案 9 未构建" });
    else await stage(name, () => run(["run", "-A", script], {
      BROWSER_TOOLBOX_E2E_EXTENSION_PATH: pagesCanary.extensionPath,
      BROWSER_TOOLBOX_NEW_TAB_COMPAT_PATH: pagesCompatPath,
      BROWSER_TOOLBOX_HELP_COMPAT_PATH: pagesCompatPath,
      BROWSER_TOOLBOX_HELP_COMPAT_PLAN_VERSION: "8",
      BROWSER_TOOLBOX_SETTINGS_COMPAT_PATH: pagesCompatPath,
      BROWSER_TOOLBOX_SETTINGS_COMPAT_INDEPENDENT: "true",
      BROWSER_TOOLBOX_CUA_LAUNCH_QUEUE: ["-pages-new-tab", "-pages-help", "-pages-ui"].includes(suffix)
        ? pageCuaQueue : "",
      BROWSER_TOOLBOX_UI_COMPAT_PATH: report.uiCompatPath,
      BROWSER_TOOLBOX_UI_GROUP: "both",
      BROWSER_TOOLBOX_UI_BROWSER_URL: "",
      BROWSER_TOOLBOX_UI_PREPARATION_REPORT: "",
      BROWSER_TOOLBOX_UI_FOCUS_HANDSHAKE_DIR: "",
      BROWSER_TOOLBOX_MARKS_COMPAT_PATH: report.marksCompatPath,
      BROWSER_TOOLBOX_VOMNIBAR_COMPAT_PATH: report.vomnibarCompatPath,
      BROWSER_TOOLBOX_HINTS_COMPAT_PATH: visualCanary.extensionPath,
      BROWSER_TOOLBOX_VISUAL_COMPAT_PATH: findCanary.extensionPath,
      BROWSER_TOOLBOX_FIND_COMPAT_PATH: inputCanary.extensionPath,
      BROWSER_TOOLBOX_INPUT_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
      ...Object.fromEntries(["HELP", "SETTINGS", "UI", "MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT"]
        .map((kind) => [`BROWSER_TOOLBOX_${kind}_PLAN_VERSION`, "9"])),
      ...Object.fromEntries(["UI", "MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT"]
        .map((kind) => [`BROWSER_TOOLBOX_${kind}_KEEP_OPEN`, "false"])),
      BROWSER_TOOLBOX_E2E_HEADLESS: "true",
      BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
      BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
      ...Object.fromEntries(["NEW_TAB", "HELP", "SETTINGS", "UI", "MARKS", "VOMNIBAR", "HINTS", "VISUAL", "FIND", "INPUT", "COMMAND_RUNTIME"]
        .map((kind) => [`BROWSER_TOOLBOX_${kind}_REPORT`, pagesOutput(suffix)])),
    }));
  }
  // 保留原有阶段顺序，在末尾追加动态编辑器对照，避免专项结果脱离完整门禁。
  if (!pagesCanary) {
    report.stages.push({ name: "方案 1 与方案 9 动态编辑器对照", status: "skipped", reason: "方案 9 未构建" });
  } else {
    await stage("方案 1 与方案 9 动态编辑器对照", () =>
      run(["run", "-A", "tests/e2e/canary/e2e_dynamic_editors_canary.js"], {
        BROWSER_TOOLBOX_DYNAMIC_COMPAT_PATH: path.join(temporary, "browser-toolbox"),
        BROWSER_TOOLBOX_DYNAMIC_CANARY_PATH: pagesCanary.extensionPath,
        BROWSER_TOOLBOX_DYNAMIC_REPORT: pagesOutput("-pages-dynamic-editors") ||
          path.join(temporary, "pages-dynamic-editors.json"),
      }));
  }
  if (pagesCanary) await Deno.remove(path.dirname(pagesCanary.extensionPath), { recursive: true });
  if (builtPagesCompat) await Deno.remove(path.dirname(builtPagesCompat.extensionPath), { recursive: true });
  if (uiCanary) await Deno.remove(path.dirname(uiCanary.extensionPath), { recursive: true });
  if (marksCanary) await Deno.remove(path.dirname(marksCanary.extensionPath), { recursive: true });
  if (vomnibarCanary) await Deno.remove(path.dirname(vomnibarCanary.extensionPath), { recursive: true });
  if (hintsCanary) await Deno.remove(path.dirname(hintsCanary.extensionPath), { recursive: true });
  if (visualCanary) {
    await Deno.remove(path.dirname(visualCanary.extensionPath), { recursive: true });
  }
  if (findCanary) await Deno.remove(path.dirname(findCanary.extensionPath), { recursive: true });
  if (inputCanary) await Deno.remove(path.dirname(inputCanary.extensionPath), { recursive: true });
}

try {
  let artifacts;
  await stage("产物构建与归档校验", async () => {
    artifacts = await buildArtifacts({ root, output: temporary });
    report.artifacts = artifacts;
  });
  const defaultExtension = !skipE2e && artifacts && report.browser
    ? path.join(temporary, "browser-toolbox")
    : null;
  if (!defaultExtension) {
    report.stages.push({
      name: "冻结旧运行时性能基线",
      status: "skipped",
      reason: "浏览器/E2E 或产物未就绪",
    });
  }
  const businessChecks = [
    ["快捷工具 E2E", "tests/e2e/core/e2e_quick_tools.js"],
    ["工作台与跨工具联动 E2E", "tests/e2e/studio/e2e_studio.js"],
    ["本地二维码和 JSON 树 E2E", "tests/e2e/core/e2e_local_tools.js"],
    ["标签管理与智能链接复制 E2E", "tests/e2e/core/e2e_tab_management.js"],
    ["标签整理、关闭保护和工作区 E2E", "tests/e2e/core/e2e_tab_organization.js"],
    ["当前网页表格、图片和关键词 E2E", "tests/e2e/core/e2e_page_actions.js"],
    ["智能划词 E2E", "tests/e2e/core/e2e_smart_selection.js"],
    ["智能划词同 ID 升级 E2E", "tests/e2e/core/e2e_smart_selection_upgrade.js"],
    ["智能划词来源与开关 E2E", "tests/e2e/core/e2e_smart_selection_guards.js"],
    ["智能划词选区保真 E2E", "tests/e2e/core/e2e_smart_selection_fidelity.js"],
    ["智能划词授权与生命周期 E2E", "tests/e2e/core/e2e_smart_selection_lifecycle.js"],
    ["智能划词与全文搜索交接 E2E", "tests/e2e/core/e2e_smart_selection_handoff.js"],
    ["跨网页摘录与划词对比 E2E", "tests/e2e/core/e2e_selection_clips.js"],
    ["跨标签正文搜索 E2E", "tests/e2e/core/e2e_tab_full_text_search.js"],
    ["跨标签正文搜索生命周期 E2E", "tests/e2e/core/e2e_tab_full_text_lifecycle.js"],
    ["跨标签正文搜索摘录手稿 E2E", "tests/e2e/core/e2e_tab_full_text_draft.js"],
    ["跨标签正文搜索性能 E2E", "tests/e2e/core/e2e_tab_full_text_performance.js"],
    ["网页转 Markdown E2E", "tests/e2e/core/e2e_markdown.js"],
    ["网页转 Markdown 编辑器 E2E", "tests/e2e/core/e2e_markdown_editor.js"],
    ["网页转 Markdown 模板 E2E", "tests/e2e/core/e2e_markdown_templates.js"],
    ["网页转 Markdown 附件合成响应专项", "tests/e2e/core/e2e_markdown_archive.js"],
    ["BrowserToolbox E2E", "tests/e2e/core/e2e_browser_toolbox.js"],
    ["设置引导与站点规则 E2E", "tests/e2e/core/e2e_settings_guidance.js"],
    ["超级拖拽尺寸调整 E2E", "tests/e2e/core/e2e_super_drag_resize.js"],
    ["超级拖拽放大图片平移 E2E", "tests/e2e/core/e2e_super_drag_image_pan.js"],
    ["超级拖拽提示 E2E", "tests/e2e/core/e2e_super_drag_feedback.js"],
    ["配置同 ID 升级与持久恢复 E2E", "tests/e2e/core/e2e_configuration_migration.js"],
    ["命令身份、组件授权与文档恢复 E2E", "tests/e2e/core/e2e_command_runtime.js"],
  ];
  const knownScripts = new Set(businessChecks.map(([, script]) => script));
  if (selected && [...selected].some((script) => !knownScripts.has(script))) {
    throw new Error("选测清单引用了未登记的 E2E 脚本");
  }
  for (const [name, script] of businessChecks) {
    if (selected && !selected.has(script)) {
      report.stages.push({ name, status: "skipped", reason: excluded });
      continue;
    }
    if (!defaultExtension) {
      report.stages.push({
        name,
        status: "skipped",
        reason: skipE2e ? "用户指定 --skip-e2e" : "浏览器或产物准备失败",
      });
    } else {
      await stage(name, () => {
        // 完整与按需验证一旦命中工作台，都执行同一份完整分组清单。
        const args = ["run", "-A", script];
        if (script === "tests/e2e/studio/e2e_studio.js") {
          currentStageMeta.studioGroups = studioGroups;
          args.push("--groups", studioGroups.join(","));
        }
        return run(args, {
          BROWSER_TOOLBOX_E2E_EXTENSION_PATH: defaultExtension,
          BROWSER_TOOLBOX_E2E_HEADLESS: "true",
          // 统一验证不写入手工指定的专项截图目录。
          BROWSER_TOOLBOX_E2E_ARTIFACT_DIR: "",
          // 完整门禁始终创建隔离浏览器，不继承日常或人工验收的 CDP 会话。
          BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
          BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
          BROWSER_TOOLBOX_CONFIGURATION_REPORT: reportPathWithSuffix("-configuration"),
          BROWSER_TOOLBOX_COMMAND_RUNTIME_REPORT: reportPathWithSuffix("-command-runtime"),
        });
      });
    }
  }
  if (selected) {
    // 未选择的对照也逐项留在报告里，禁止把按需验证当作全量通过。
    const recorded = new Set(report.stages.map(({ name }) => name));
    for (const name of requiredChecks) {
      if (!recorded.has(name)) report.stages.push({ name, status: "skipped", reason: excluded });
    }
  } else {
    await runCanaries(defaultExtension);
  }
  const fullGate = requireFull || (changedSince && !selected);
  if (fullGate && !report.stages.some((s) => s.status === "failed")) {
    await stage("核对全量无头验证范围", () => {
      const status = report.stages.some((s) => s.status === "skipped") ? "partial" : "passed";
      verifyScope({ ...report, status }, report.commit);
    });
  }
  if (storeZipOutput && !report.stages.some(({ status }) => status === "failed")) {
    await stage("保留已验证的 Chrome 应用商店 ZIP", async () => {
      const passed = new Set(report.stages.filter(({ status }) => status === "passed").map(({ name }) => name));
      if (!passed.has("快捷工具 E2E") || !passed.has("标签管理与智能链接复制 E2E") ||
        !passed.has("配置同 ID 升级与持久恢复 E2E")) {
        throw new Error("商店 ZIP 的快捷工具、标签管理与智能链接复制、配置升级检查均须通过");
      }
      const store = artifacts.artifacts.find(({ kind }) => kind === "chrome-store");
      const filename = path.basename(store.file);
      const output = path.join(storeZipOutput, filename);
      await Deno.mkdir(storeZipOutput, { recursive: true });
      await Deno.copyFile(path.join(temporary, store.file), output);
      await Deno.writeTextFile(`${output}.sha256`, `${store.sha256}  ${filename}\n`);
      console.log(`商店 ZIP ${filename}，提交 ${artifacts.commit}，SHA-256 ${store.sha256}`);
    });
  }
} finally {
  await Deno.remove(temporary, { recursive: true });
}
report.finishedAt = new Date().toISOString();
const failed = report.stages.some((entry) => entry.status === "failed");
const skipped = report.stages.some((entry) => entry.status === "skipped");
report.status = failed ? "failed" : skipped ? "partial" : "passed";
for (const entry of report.stages) {
  console.log(
    `${entry.status.toUpperCase()} ${entry.name}${entry.reason ? `：${entry.reason}` : ""}`,
  );
}
if (reportFile) {
  await Deno.mkdir(path.dirname(reportFile), { recursive: true });
  await Deno.writeTextFile(reportFile, JSON.stringify(report, null, 2) + "\n");
  console.log(`验证报告：${reportFile}`);
}
console.log(
  failed
    ? "验证失败。"
    : skipped
    ? "局部检查结束；存在未执行阶段，不能视为完整门禁通过。"
    : "完整自动化门禁通过；人工平台、屏幕阅读器和商店状态需独立验收。",
);
if (failed) Deno.exit(1);
