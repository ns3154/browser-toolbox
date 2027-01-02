// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { assertRuntimeEvidence } from "../../scripts/ci/ci_runtime_evidence.js";
import { compareRuntimePerformance } from "../../scripts/perf/runtime_performance.js";
import { createRuntimeSamples } from "../fixtures/ci_runtime_samples.js";

function verify({ baselines, candidate }, plan = 6) {
  return assertRuntimeEvidence(baselines, candidate, plan);
}

function reject(change) {
  const samples = createRuntimeSamples(6);
  change(samples.candidate, samples.baselines);
  assert.throws(() => verify(samples), Error, String(change));
}

function fixed(p, key, value) {
  const stats = p[key];
  p[key.replace(/Ms$/, "SamplesMs")].fill(value);
  Object.assign(stats, { min: value, max: value, p95: value });
}

Deno.test("九个方案复核有序三份冻结报告和候选报告，兼容匿名相对路径且不改输入", () => {
  for (let plan = 1; plan <= 9; plan++) {
    const samples = createRuntimeSamples(plan);
    assert.equal(verify(samples, plan), true);
    const { baselines, candidate } = samples;
    for (const item of [...baselines, candidate]) item.profile = item.profile.slice(1);
    const before = structuredClone(samples);
    const rows = candidate.performance.relativeComparisons;
    assert.deepEqual(rows[0].baselineValues, [42, 40, 41]);
    assert.equal(rows[0].previous, 41);
    assert.equal(rows[3].current, 9.5);
    assert.equal(verify(samples, plan), true);
    assert.deepEqual(samples, before);
  }
});

Deno.test("拒绝方案、分组、身份、采样先后或测量协议不符", () => {
  const samples = createRuntimeSamples(6);
  for (const plan of [0, 10, "6", 1.5, NaN, 1, 7]) assert.throws(() => verify(samples, plan));
  for (
    const change of [
      (_, b) => b.pop(),
      (_, b) => b.reverse(),
      (_, b) => b[2].profile = b[0].profile,
      (_, b) => b[1].extensionPath = "other",
      (_, b) => b[1].canary = true,
      (_, b) => b[0].status = "failed",
      (_, b) => b[0].performance.relativeBudgetPassed = false,
      (c) => c.baseline = true,
      (c) => c.canary = false,
      (c) => c.trace = true,
      (c) => c.status = "failed",
      (c) => c.browser = "Chrome/other",
      (c) => delete c.profile,
      (c, b) => c.profile = "tmp/.." + b[1].profile,
      (c, b) => c.extensionPath = b[1].extensionPath,
      (c, b) => c.startedAt = b[2].startedAt,
      (c, b) => [...b, c].forEach((r) => r.performance.protocol = "other"),
      (c) => c.performance.baselineComparison.paths.reverse(),
      (c) => c.performance.baselineComparison.aggregation = "single-p95",
    ]
  ) reject(change);
});

Deno.test("四份报告逐份拦截冷暖和编译样本缺失、损坏、错位及伪造 P95", () => {
  for (
    const change of [
      (p) => delete p.initializationObservedMs.rawSamples,
      (p) => p.initializationObservedMs.rawSamples.pop(),
      (p) => p.initializationObservedMs.rawSamples[30] = -1,
      (p) => p.initializationObservedMs.coldDocuments.max++,
      (p) => p.initializationObservedMs.coldDocuments.p95 += .001,
      (p) => p.initializationObservedMs.warmCacheReloads.p95 += .001,
      (p) => p.initializationTimings[10].sample = 11,
      (p) => p.initializationTimings[40].readyMs++,
      (p) => delete p.compileSamplesMs,
      (p) => p.compileSamplesMs.push(0),
      (p) => p.compileSamplesMs[0] = Infinity,
      (p) => p.compileSamplesMs[3] += .01,
      (p) => p.v8CompileMs.p95 -= .001,
      (p) => p.v8CompileMs.samples--,
      (p) => p.scriptExecutionMs.samples--,
      (p) => p.inputSyncMs.p95 = "0.125",
      (p) => p.hintDetails[1].candidates--,
      (p) => p.commandFeedbackMs.min = NaN,
      (p) => p.memory.samples[1].heapBytes++,
      (p) => p.memory.samples[2].cycle++,
      (p) => p.memory.stableHeapBytes.p95++,
      (p) => p.memory.finalToFirstRatio = .5,
    ]
  ) {
    for (let i = 0; i < 4; i++) reject((c, b) => change([...b, c][i].performance));
  }
});

Deno.test("逐份复核四项正式计时的原数组、最近秩 P95 和极值", () => {
  for (const metric of ["scriptExecution", "inputSync", "commandFeedback", "hintsActivation"]) {
    for (let i = 0; i < 4; i++) {
      for (
        const change of [
          (p, key) => delete p[key],
          (p, key) => p[key].pop(),
          (p, key) => p[key].push(0),
          (p, key) => delete p[key][10],
          (p, key) => p[key][10] = -1,
          (p, key) => p[key][10] = Infinity,
          (p, key) => p[key][10] = "0",
          (p, key) => p[key][0]++,
          (p, key) => p[key][p[key].length - 1] = 0,
          (p, key) => p[key][Math.floor(p[key].length * .05)] = p[key][0],
        ]
      ) {
        const samples = createRuntimeSamples(6);
        const report = [...samples.baselines, samples.candidate][i];
        change(report.performance, metric + "SamplesMs");
        assert.throws(() => verify(samples), /原始样本/, String(change));
      }
    }
  }
});

Deno.test("绝对预算和内存增长必须独立通过，不能靠更改预算和通过标志放行", () => {
  for (
    const change of [
      (c) => c.performance.absoluteBudgetPassed = false,
      (c) => c.performance.budget.relativeRegressionPercent = 26,
      (c) => c.performance.budget.noiseFloorMs = .3,
      (c) => c.performance.budget.phase0FrozenBeforeComparison = false,
      (c) => fixed(c.performance, "hintsActivationMs", 100.001),
      (_, b) => fixed(b[0].performance, "commandFeedbackMs", 100.001),
      (c) => delete c.performance.switchMemory,
      (c) => {
        const m = c.performance.switchMemory;
        m.samples[10].heapBytes = m.samples[1].heapBytes * 1.5;
        m.finalToFirstRatio = 1.5;
      },
    ]
  ) reject(change);
  for (const value of [2, 2.000001]) {
    const samples = createRuntimeSamples(6);
    const { baselines, candidate } = samples;
    for (const r of [...baselines, candidate]) fixed(r.performance, "inputSyncMs", value);
    candidate.performance.relativeComparisons = compareRuntimePerformance(candidate, baselines);
    if (value === 2) assert.equal(verify(samples), true);
    else assert.throws(() => verify(samples), /同步输入/);
  }
});

Deno.test("六项对照的名称、原值、三次顺序、中位数、增幅和结论必须逐一匹配", () => {
  reject((c) => c.performance.relativeBudgetPassed = false);
  reject((c) => c.performance.relativeComparisons.pop());
  for (let i = 0; i < 6; i++) {
    for (
      const change of [
        (row) => row.name = "替换指标",
        (row) => row.current += .01,
        (row) => row.previous += .01,
        (row) => row.baselineValues[1] += .01,
        (row) => row.regressionPercent += .01,
        (row) => row.passed = false,
      ]
    ) reject((c) => change(c.performance.relativeComparisons[i]));
  }
});

Deno.test("守住 25% 和 0.25 ms 边界，数据一致但伪造通过仍须拦截", () => {
  for (const [key, limit, index] of [["scriptExecutionMs", 10, 2], ["inputSyncMs", .25, 4]]) {
    const samples = createRuntimeSamples(6);
    const { baselines, candidate } = samples;
    const p = candidate.performance;
    fixed(p, key, limit);
    p.relativeComparisons = compareRuntimePerformance(candidate, baselines);
    assert.equal(verify(samples), true);
    fixed(p, key, limit + .000001);
    p.relativeComparisons = compareRuntimePerformance(candidate, baselines);
    assert.equal(p.relativeComparisons[index].passed, false);
    p.relativeComparisons[index].passed = true;
    assert.throws(() => verify(samples), /超限/);
  }
});
