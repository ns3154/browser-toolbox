// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import * as path from "node:path";
import { compareRuntimePerformance } from "../../../scripts/perf/runtime_performance.js";

const protocol = "dual-frame-initialization-isolated-ready-hints-v4";
const fixtureRoot = path.resolve("tests", "runtime-performance-fixtures");
const metrics = [
  { name: "冷文档初始化观测", path: ["initializationObservedMs", "coldDocuments"] },
  { name: "热缓存初始化观测", path: ["initializationObservedMs", "warmCacheReloads"] },
  { name: "脚本执行", path: ["scriptExecutionMs"] },
  { name: "V8 编译", path: ["v8CompileMs"] },
  { name: "同步输入", path: ["inputSyncMs"] },
  { name: "稳定内存", path: ["memory", "stableHeapBytes"] },
];
const typicalValues = [40, 32, 8, 8, 0.4, 2_000_000];

function report(values, { baseline = false, id = 0 } = {}) {
  const [cold, warm, script, compile, input, heap] = values;
  const stats = (p95, samples) => ({ samples, p95, min: p95, max: p95 });
  const identity = baseline ? `baseline-${id}` : `candidate-${id}`;
  return {
    startedAt: "2026-12-19T06:56:23.507Z",
    baseline,
    trace: false,
    canary: false,
    browser: "Chrome/152.0.7977.64",
    extensionPath: baseline
      ? path.join(fixtureRoot, "frozen-runtime")
      : path.join(fixtureRoot, identity, "extension"),
    profile: path.join(fixtureRoot, identity, "profile"),
    fixtureUrl: "http://127.0.0.1:12345/fixture",
    status: baseline ? "passed" : "running",
    checks: [{ name: "合成运行时检查", status: "passed", durationMs: 10 }],
    performance: {
      protocol,
      initializationObservedMs: {
        coldDocuments: stats(cold, 30),
        warmCacheReloads: stats(warm, 30),
        rawSamples: [...Array(30).fill(cold), ...Array(30).fill(warm)],
        includes: "本地导航、页面解析、脚本初始化和原生观测往返",
      },
      scriptExecutionMs: stats(script, 60),
      v8CompileMs: stats(compile, 60),
      inputSyncMs: stats(input, 1000),
      hintsActivationMs: stats(40, 30),
      commandFeedbackMs: stats(0.1, 30),
      memory: {
        samples: Array.from({ length: 11 }, (_, index) => ({
          cycle: index * 10,
          heapBytes: heap,
          domNodes: 2000,
        })),
        stableHeapBytes: stats(heap, 10),
        finalToFirstRatio: 1,
        scope: "固定页面强制 GC 后的页面进程 JS 堆",
      },
      budget: {
        inputSyncP95Ms: 2,
        hintsActivationP95Ms: 100,
        commandFeedbackP95Ms: 100,
        relativeRegressionPercent: 25,
        noiseFloorMs: 0.25,
        phase0FrozenBeforeComparison: true,
      },
      absoluteBudgetPassed: true,
    },
  };
}

function baselineReports(values = typicalValues) {
  return [0, 1, 2].map((id) => report(values, { baseline: true, id }));
}

function setP95(target, index, value) {
  const entry = metrics[index].path.reduce((current, part) => current[part], target.performance);
  entry.p95 = value;
  entry.min = value;
  entry.max = value;
  if (index < 2) {
    target.performance.initializationObservedMs.rawSamples.splice(
      index * 30,
      30,
      ...Array(30).fill(value),
    );
  }
  if (index === 5) {
    for (const sample of target.performance.memory.samples) sample.heapBytes = value;
  }
}

function comparisonAt(current, baselines, index) {
  const comparisons = compareRuntimePerformance(current, baselines);
  assert.equal(comparisons.length, metrics.length);
  assert.equal(comparisons[index].name, metrics[index].name);
  return comparisons[index];
}

Deno.test("六项指标分别取三次 P95 的中位数，保留采样顺序且不修改报告", () => {
  const samples = [
    [10, 2000, 3, 40, 0.002, 300_000_000],
    [0.1, 20, 3000, 4, 0.2, 3_000_000],
    [1000, 2, 30, 4000, 1.5, 50_000],
  ];
  const currentValues = [12.5, 24, 37.500001, 50, 0.25, 3_750_001];
  const expectedPrevious = [10, 20, 30, 40, 0.2, 3_000_000];
  const expectedPassed = [true, true, false, true, true, false];
  const current = report(currentValues);
  const baselines = samples.map((values, id) => report(values, { baseline: true, id }));
  const saved = structuredClone({ current, baselines });
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];

  for (const order of orders) {
    const comparisons = compareRuntimePerformance(current, order.map((index) => baselines[index]));
    assert.equal(comparisons.length, metrics.length);
    for (const [index, item] of comparisons.entries()) {
      assert.equal(item.name, metrics[index].name);
      assert.equal(item.current, currentValues[index]);
      assert.equal(item.previous, expectedPrevious[index]);
      assert.deepEqual(item.baselineValues, order.map((position) => samples[position][index]));
      assert.ok(
        Math.abs(
          item.regressionPercent - (currentValues[index] / expectedPrevious[index] - 1) * 100,
        ) <
          1e-9,
      );
      assert.equal(item.passed, expectedPassed[index]);
    }
  }
  assert.deepEqual({ current, baselines }, saved);
});

Deno.test("六项指标恰好增加 25% 时通过，刚超过即失败", () => {
  const baselines = baselineReports();
  for (const [index, metric] of metrics.entries()) {
    const current = report(typicalValues);
    setP95(current, index, typicalValues[index] * 1.25);
    const boundary = comparisonAt(current, baselines, index);
    assert.equal(boundary.passed, true, `${metric.name} 的 25% 边界应通过`);
    assert.equal(boundary.regressionPercent, 25);

    setP95(current, index, typicalValues[index] * 1.25 + (index === 5 ? 1 : 0.00000001));
    const above = comparisonAt(current, baselines, index);
    assert.ok(above.regressionPercent > 25, `${metric.name} 必须按原始精度计算增幅`);
    assert.equal(above.passed, false, `${metric.name} 略超 25% 应失败`);
  }
});

Deno.test("时间噪声地板是 0.25ms 的绝对上限，不是额外增量", () => {
  for (let index = 0; index < 5; index++) {
    const values = [...typicalValues];
    values[index] = 0.1;
    const baselines = baselineReports(values);
    const current = report(values);
    setP95(current, index, 0.25);
    const boundary = comparisonAt(current, baselines, index);
    assert.equal(boundary.regressionPercent, 150);
    assert.equal(boundary.passed, true, `${metrics[index].name} 的 0.25ms 边界应通过`);
    setP95(current, index, 0.25000001);
    assert.equal(comparisonAt(current, baselines, index).passed, false);

    values[index] = 0.4;
    const noExtraAllowance = report(values);
    setP95(noExtraAllowance, index, 0.51);
    assert.equal(comparisonAt(noExtraAllowance, baselineReports(values), index).passed, false);
  }
});

Deno.test("稳定内存只比较 25% 门槛，不使用时间噪声地板", () => {
  const values = [...typicalValues];
  values[5] = 0.1;
  const baselines = baselineReports(values);
  const current = report(values);
  setP95(current, 5, 0.125);
  assert.equal(comparisonAt(current, baselines, 5).passed, true);
  setP95(current, 5, 0.126);
  const above = comparisonAt(current, baselines, 5);
  assert.ok(above.current < 0.25);
  assert.equal(above.passed, false);
});

Deno.test("零基线按原有时间和内存规则判断", () => {
  const values = [0, 0, 0, 0, 0, 0];
  const baselines = baselineReports(values);
  const current = report(values);
  const unchanged = compareRuntimePerformance(current, baselines);
  assert.equal(unchanged.length, metrics.length);
  for (const item of unchanged) {
    assert.equal(item.previous, 0);
    assert.deepEqual(item.baselineValues, [0, 0, 0]);
    assert.ok(Object.hasOwn(item, "regressionPercent"));
    assert.equal(item.passed, true);
  }

  setP95(current, 4, 0.25);
  assert.equal(comparisonAt(current, baselines, 4).passed, true);
  setP95(current, 4, 0.25000001);
  assert.equal(comparisonAt(current, baselines, 4).passed, false);
  setP95(current, 5, 0.1);
  assert.equal(comparisonAt(current, baselines, 5).passed, false);
});

Deno.test("单份旧报告仍能比较，并保留单个基线值", () => {
  const currentValues = [30, 40, 8, 10, 0.2, 2_000_001];
  const current = report(currentValues);
  const baseline = report(typicalValues, { baseline: true });
  const comparisons = compareRuntimePerformance(current, [baseline]);
  assert.equal(comparisons.length, metrics.length);
  for (const [index, item] of comparisons.entries()) {
    assert.equal(item.name, metrics[index].name);
    assert.equal(item.current, currentValues[index]);
    assert.equal(item.previous, typicalValues[index]);
    assert.deepEqual(item.baselineValues, [typicalValues[index]]);
    assert.equal(item.regressionPercent, (currentValues[index] / typicalValues[index] - 1) * 100);
    assert.equal(item.passed, true);
  }
  assert.equal(comparisons[0].regressionPercent, -25);
});

Deno.test("旧单报告比较沿用历史字段，不要求新增的原始样本校验", () => {
  const current = report(typicalValues);
  const baseline = report(typicalValues, { baseline: true });
  delete current.performance.initializationObservedMs.rawSamples;
  delete baseline.performance.initializationObservedMs.rawSamples;
  const comparisons = compareRuntimePerformance(current, [baseline]);
  assert.equal(comparisons.length, metrics.length);
  for (const [index, item] of comparisons.entries()) {
    assert.equal(item.previous, typicalValues[index]);
    assert.deepEqual(item.baselineValues, [typicalValues[index]]);
    assert.equal(item.passed, true);
  }
});

Deno.test("不完整、失败或协议不一致的基线不能静默跳过", () => {
  const current = report(typicalValues);
  const baselines = baselineReports();
  assert.throws(() => compareRuntimePerformance(current, null));
  assert.throws(() => compareRuntimePerformance(current, []));
  assert.throws(() => compareRuntimePerformance(current, baselines.slice(0, 2)));
  assert.throws(() => compareRuntimePerformance(current, [...baselines, baselines[0]]));
  assert.throws(() => compareRuntimePerformance(null, baselines));

  for (let index = 0; index < baselines.length; index++) {
    for (
      const invalidate of [
        (entry) => entry.status = "failed",
        (entry) => entry.status = "running",
        (entry) => entry.baseline = false,
        (entry) => entry.performance.protocol = "different-protocol",
        (entry) => delete entry.performance,
      ]
    ) {
      const broken = structuredClone(baselines);
      invalidate(broken[index]);
      assert.throws(() => compareRuntimePerformance(current, broken));
    }
  }
  const missingCurrentProtocol = structuredClone(current);
  delete missingCurrentProtocol.performance.protocol;
  assert.throws(() => compareRuntimePerformance(missingCurrentProtocol, baselines));
});

Deno.test("三份冻结报告及候选报告必须各自使用独立 profile", () => {
  const baselines = baselineReports();
  for (let index = 1; index < baselines.length; index++) {
    for (
      const duplicatePath of [
        baselines[0].profile,
        `${baselines[0].profile}${path.sep}..${path.sep}profile`,
      ]
    ) {
      const duplicated = structuredClone(baselines);
      duplicated[index].profile = duplicatePath;
      assert.throws(
        () => compareRuntimePerformance(report(typicalValues), duplicated),
        `第 ${index + 1} 份冻结报告不得复用第一份 profile`,
      );
    }
  }
  for (const [index, baseline] of baselines.entries()) {
    for (
      const duplicatePath of [
        baseline.profile,
        `${baseline.profile}${path.sep}..${path.sep}profile`,
      ]
    ) {
      const current = report(typicalValues);
      current.profile = duplicatePath;
      assert.throws(
        () => compareRuntimePerformance(current, baselines),
        `候选报告不得复用第 ${index + 1} 份冻结报告的 profile`,
      );
    }
  }
});

Deno.test("同组冻结报告必须使用同一旧版和浏览器，候选浏览器也必须一致", () => {
  const baselines = baselineReports();
  for (let index = 0; index < baselines.length; index++) {
    const differentBrowser = structuredClone(baselines);
    differentBrowser[index].browser = "Chrome/152.0.7977.65";
    assert.throws(() => compareRuntimePerformance(report(typicalValues), differentBrowser));

    const differentExtension = structuredClone(baselines);
    differentExtension[index].extensionPath = path.join(fixtureRoot, "another-frozen-runtime");
    assert.throws(() => compareRuntimePerformance(report(typicalValues), differentExtension));
  }
  const current = report(typicalValues);
  current.browser = "Chrome/152.0.7977.65";
  assert.throws(() => compareRuntimePerformance(current, baselines));
});

Deno.test("冻结报告以各自 30+30 个原始样本复核 P95，不改变原始顺序", () => {
  const baselines = baselineReports();
  const initialization = baselines[1].performance.initializationObservedMs;
  initialization.rawSamples = [
    200,
    ...Array(28).fill(20),
    40,
    100,
    ...Array(28).fill(16),
    32,
  ];
  initialization.coldDocuments = { samples: 30, p95: 40, min: 20, max: 200 };
  initialization.warmCacheReloads = { samples: 30, p95: 32, min: 16, max: 100 };
  const originalSamples = [...initialization.rawSamples];
  const comparisons = compareRuntimePerformance(report(typicalValues), baselines);
  assert.deepEqual(comparisons[0].baselineValues, [40, 40, 40]);
  assert.deepEqual(comparisons[1].baselineValues, [32, 32, 32]);
  assert.deepEqual(initialization.rawSamples, originalSamples);
});

const invalidInitializationSamples = [
  ["缺失原始样本", (entry) => delete entry.rawSamples],
  ["原始样本不足 60 个", (entry) => entry.rawSamples.pop()],
  ["原始样本超过 60 个", (entry) => entry.rawSamples.push(0)],
  ["原始样本包含非有限值", (entry) => entry.rawSamples[1] = NaN],
  ["冷文档样本数不是 30", (entry) => entry.coldDocuments.samples = 29],
  ["热缓存样本数不是 30", (entry) => entry.warmCacheReloads.samples = 29],
  ["冷文档 P95 与样本不符", (entry) => entry.coldDocuments.p95 += 1],
  ["热缓存 P95 与样本不符", (entry) => entry.warmCacheReloads.p95 += 1],
];

for (const [name, invalidate] of invalidInitializationSamples) {
  Deno.test(`第 1、2 或 3 份冻结报告${name}时拒绝比较`, () => {
    for (let index = 0; index < 3; index++) {
      const baselines = baselineReports();
      invalidate(baselines[index].performance.initializationObservedMs);
      assert.throws(
        () => compareRuntimePerformance(report(typicalValues), baselines),
        `第 ${index + 1} 份冻结报告${name}时不得回退或跳过`,
      );
    }
  });

  Deno.test(`候选报告${name}时拒绝比较`, () => {
    const current = report(typicalValues);
    invalidate(current.performance.initializationObservedMs);
    assert.throws(() => compareRuntimePerformance(current, baselineReports()));
  });
}

Deno.test("任一候选或基线指标缺失、非数值、非有限或为负时拒绝比较", () => {
  const invalidValues = [undefined, null, "10", NaN, Infinity, -Infinity, -1];
  for (const [index, metric] of metrics.entries()) {
    for (const invalid of invalidValues) {
      const current = report(typicalValues);
      setP95(current, index, invalid);
      assert.throws(
        () => compareRuntimePerformance(current, baselineReports()),
        `${metric.name} 的候选值 ${String(invalid)} 应被拒绝`,
      );
      for (let baselineIndex = 0; baselineIndex < 3; baselineIndex++) {
        const baselines = baselineReports();
        setP95(baselines[baselineIndex], index, invalid);
        assert.throws(
          () => compareRuntimePerformance(report(typicalValues), baselines),
          `${metric.name} 的第 ${baselineIndex + 1} 次基线值 ${String(invalid)} 应被拒绝`,
        );
      }
    }
  }
});
