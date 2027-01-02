// SPDX-License-Identifier: GPL-3.0-or-later
import { compareRuntimePerformance } from "../../scripts/perf/runtime_performance.js";

function stats(p95, samples, raw) {
  return { samples, p95, min: raw ? Math.min(...raw) : p95, max: raw ? Math.max(...raw) : p95 };
}

// 样本倒序排列，让最近秩 P95 与最大值及未排序时同一位置的值都不同。
function samples(p95, count, divisor = 16) {
  return Array.from({ length: count }, (_, i) => p95 + (Math.floor(count * .05) - i) / divisor);
}

function memory(heapBytes) {
  return {
    samples: Array.from({ length: 11 }, (_, i) => ({
      cycle: i * 10,
      heapBytes: i === 0 ? heapBytes + 1000 : heapBytes,
      domNodes: 2000,
    })),
    finalToFirstRatio: 1,
  };
}

function report(group, plan, index, delta) {
  const baseline = index < 3;
  const cold = samples(40 + delta, 30);
  const warm = samples(30 + delta, 30);
  const rawSamples = [...cold, ...warm];
  const compileSamplesMs = samples(8 + delta, 60);
  const scriptExecutionSamplesMs = samples(7 + delta, 60);
  const inputSyncSamplesMs = samples(.125, 1000, 8192);
  const commandFeedbackSamplesMs = samples(.5, 30, 64);
  const hintsActivationSamplesMs = samples(40, 30);
  const heap = 2_000_000 + delta * 1000;
  return {
    startedAt: new Date(Date.UTC(2026, 0, 1, 0, Number(group[0]), index)).toISOString(),
    status: "passed",
    baseline,
    canary: !baseline && plan > 1,
    trace: false,
    browser: "Chrome/152.0.7977.64",
    profile: `/profiles/${group}-${index}`,
    extensionPath: baseline ? "builds/frozen-runtime" : `builds/plan-${plan}`,
    performance: {
      protocol: "dual-frame-initialization-isolated-ready-hints-v4",
      initializationFixtureFrames: 2,
      behaviorFixtureFrames: 2,
      initializationObservedMs: {
        rawSamples,
        coldDocuments: stats(40 + delta, 30, cold),
        warmCacheReloads: stats(30 + delta, 30, warm),
      },
      initializationTimings: rawSamples.map((ms, sample) => ({
        sample,
        navigationMs: ms - 4,
        readyMs: 4,
        timings: null,
      })),
      scriptExecutionSamplesMs,
      scriptExecutionMs: stats(7 + delta, 60, scriptExecutionSamplesMs),
      compileSamplesMs,
      v8CompileMs: stats(8 + delta, 60, compileSamplesMs),
      inputSyncSamplesMs,
      inputSyncMs: stats(.125, 1000, inputSyncSamplesMs),
      hintsFixtureSetup: { nativeContentFrames: 1, warmedHintActivations: 0 },
      hintDetails: Array.from({ length: 30 }, () => ({ candidates: 1000, total: 40 })),
      hintsActivationSamplesMs,
      hintsActivationMs: stats(40, 30, hintsActivationSamplesMs),
      commandFeedbackSamplesMs,
      commandFeedbackMs: stats(.5, 30, commandFeedbackSamplesMs),
      memory: { ...memory(heap), stableHeapBytes: stats(heap, 10) },
      ...(!baseline && { switchMemory: memory(heap) }),
      budget: {
        inputSyncP95Ms: 2,
        hintsActivationP95Ms: 100,
        commandFeedbackP95Ms: 100,
        relativeRegressionPercent: 25,
        noiseFloorMs: .25,
        phase0FrozenBeforeComparison: true,
      },
      absoluteBudgetPassed: true,
    },
  };
}

export function createRuntimeSamples(plan) {
  if (!Number.isInteger(plan) || plan < 1 || plan > 9) throw new Error("方案号无效");
  const group = ["1-3", "4-6", "7-9"][Math.floor((plan - 1) / 3)];
  const baselines = [2, 0, 1].map((delta, index) => report(group, plan, index, delta));
  const candidate = report(group, plan, plan + 2, 1.5);
  candidate.performance.baselineComparison = {
    group,
    aggregation: "median-of-three-p95",
    paths: [1, 2, 3].map((i) => `browser-toolbox-runtime-abcd/baseline-${group}-${i}.json`),
  };
  candidate.performance.relativeComparisons = compareRuntimePerformance(candidate, baselines);
  candidate.performance.relativeBudgetPassed = true;
  return { baselines, candidate };
}
