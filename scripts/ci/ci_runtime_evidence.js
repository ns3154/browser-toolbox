// SPDX-License-Identifier: GPL-3.0-or-later
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { compareRuntimePerformance } from "../perf/runtime_performance.js";

// 与 e2e_runtime_host.js 的采样协议一致，禁止用报告自报的宽松预算判定通过。
const budget = {
  inputSyncP95Ms: 2,
  hintsActivationP95Ms: 100,
  commandFeedbackP95Ms: 100,
  relativeRegressionPercent: 25,
  noiseFloorMs: .25,
  phase0FrozenBeforeComparison: true,
};

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function nonnegative(value) {
  return Number.isFinite(value) && value >= 0;
}

// 脱敏标识仅在虚拟根目录中规范化，保留重复身份，不读取文件或依赖当前目录。
function identity(value) {
  check(typeof value === "string" && value.trim(), "缺失运行时采样身份");
  const id = posix.resolve("/", value.replaceAll("\\", "/"));
  check(id !== "/", "无效的运行时采样身份");
  return id;
}

function checkSeries(stats, values, count, name, limit = Infinity) {
  check(
    Array.isArray(values) && values.length === count && Array.from(values).every(nonnegative),
    `${name}原始样本不完整`,
  );
  const sorted = values.toSorted((a, b) => a - b);
  check(
    stats?.samples === count && stats.min === sorted[0] && stats.max === sorted.at(-1) &&
      stats.p95 === sorted[Math.ceil(count * .95) - 1],
    `${name}的统计值与原始样本不一致`,
  );
  check(stats.p95 <= limit, `${name}的 P95 超出预算`);
}

function checkMemory(memory, name, stable) {
  const samples = memory?.samples;
  check(
    Array.isArray(samples) && samples.length === 11 &&
      Array.from(samples).every((s, i) =>
        s?.cycle === i * 10 && Number.isSafeInteger(s.heapBytes) && s.heapBytes > 0
      ) && memory.finalToFirstRatio === samples[10].heapBytes / samples[1].heapBytes &&
      memory.finalToFirstRatio <= 1.25,
    `${name}的内存采样或增长比不符`,
  );
  if (stable) {
    checkSeries(memory.stableHeapBytes, samples.slice(1).map((s) => s.heapBytes), 10, name);
  }
}

function checkPerformance(p, label, baseline) {
  check(
    p.absoluteBudgetPassed === true && isDeepStrictEqual(p.budget, budget) &&
      (!baseline || !("baselineComparison" in p || "relativeComparisons" in p ||
        "relativeBudgetPassed" in p)),
    `${label}的预算或绝对结论不符`,
  );
  const init = p.initializationObservedMs;
  check(
    p.initializationFixtureFrames === 2 && p.behaviorFixtureFrames === 2 &&
      Array.isArray(init?.rawSamples) && init.rawSamples.length === 60 &&
      Array.isArray(p.initializationTimings) && p.initializationTimings.length === 60 &&
      Array.from(p.initializationTimings).every((t, i) =>
        t?.sample === i && nonnegative(init.rawSamples[i]) &&
        nonnegative(t.navigationMs) && nonnegative(t.readyMs) &&
        t.readyMs === init.rawSamples[i] - t.navigationMs
      ),
    `${label}的初始化样本序号或耗时不符`,
  );
  for (const [i, stats] of [init.coldDocuments, init.warmCacheReloads].entries()) {
    const raw = init.rawSamples.slice(i * 30, i * 30 + 30);
    check(
      stats?.min === Math.min(...raw) && stats.max === Math.max(...raw),
      `${label}的初始化极值与原始样本不一致`,
    );
  }
  checkSeries(p.v8CompileMs, p.compileSamplesMs, 60, label + " V8 编译");
  checkSeries(p.scriptExecutionMs, p.scriptExecutionSamplesMs, 60, label + "脚本执行");
  checkSeries(p.inputSyncMs, p.inputSyncSamplesMs, 1000, label + "同步输入", budget.inputSyncP95Ms);
  checkSeries(
    p.commandFeedbackMs,
    p.commandFeedbackSamplesMs,
    30,
    label + "命令反馈",
    budget.commandFeedbackP95Ms,
  );
  // hintDetails.total 在正式观测后再次读钟，不能当作同一批精确耗时。
  check(
    p.hintsFixtureSetup?.nativeContentFrames === 1 &&
      p.hintsFixtureSetup.warmedHintActivations === 0 && Array.isArray(p.hintDetails) &&
      p.hintDetails.length >= 30 && p.hintDetails.every((s) => s?.candidates === 1000),
    `${label}的提示采样规模不符`,
  );
  checkSeries(
    p.hintsActivationMs,
    p.hintsActivationSamplesMs,
    30,
    label + "提示激活",
    budget.hintsActivationP95Ms,
  );
  checkMemory(p.memory, label + "稳定内存", true);
  if (!baseline) checkMemory(p.switchMemory, label + "切换内存", false);
}

export function assertRuntimeEvidence(baselines, candidate, plan) {
  check(Number.isInteger(plan) && plan >= 1 && plan <= 9, "运行时方案号无效");
  check(Array.isArray(baselines) && baselines.length === 3, "必须提供三份冻结报告");
  const group = ["1-3", "4-6", "7-9"][Math.floor((plan - 1) / 3)];
  const comparison = candidate?.performance?.baselineComparison;
  check(
    comparison?.group === group && comparison.aggregation === "median-of-three-p95" &&
      Array.isArray(comparison.paths) && comparison.paths.length === 3 &&
      Array.from(comparison.paths).every((file, i) =>
        posix.basename(identity(file)) === `baseline-${group}-${i + 1}.json`
      ),
    `方案 ${plan} 的冻结分组、顺序或聚合方式不符`,
  );
  const reports = [...baselines, candidate].map((report, i) => {
    const baseline = i < 3;
    const label = baseline ? `第 ${i + 1} 份冻结报告` : `方案 ${plan} 候选报告`;
    check(
      report?.status === "passed" && report.baseline === baseline && report.trace === false &&
        report.canary === (!baseline && plan > 1) &&
        report.performance?.protocol === "dual-frame-initialization-isolated-ready-hints-v4" &&
        typeof report.startedAt === "string" && Number.isFinite(Date.parse(report.startedAt)) &&
        (i === 0 || Date.parse(report.startedAt) > Date.parse(baselines[i - 1].startedAt)),
      `${label}的采样身份、协议或次序不符`,
    );
    checkPerformance(report.performance, label, baseline);
    return {
      ...report,
      profile: identity(report.profile),
      extensionPath: identity(report.extensionPath),
    };
  });
  check(reports[3].extensionPath !== reports[0].extensionPath, "候选构建与冻结构建重复");

  // 同一函数复核独立 profile、同版冻结构建、冷暖各 30 个原始值和 P95，再按原门槛重算六项。
  const expected = compareRuntimePerformance(reports[3], reports.slice(0, 3));
  const { relativeBudgetPassed, relativeComparisons } = candidate.performance;
  check(
    relativeBudgetPassed === true && Array.isArray(relativeComparisons) &&
      relativeComparisons.length === expected.length,
    `方案 ${plan} 的相对预算或对照数量不符`,
  );
  for (const [i, row] of expected.entries()) {
    check(
      row.passed && isDeepStrictEqual(row, relativeComparisons[i]),
      `方案 ${plan} 的${row.name}超限或相对对照与复算不符`,
    );
  }
  return true;
}
