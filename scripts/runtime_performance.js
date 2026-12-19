// SPDX-License-Identifier: GPL-3.0-or-later
import * as path from "@std/path";

const metrics = [
  {
    name: "冷文档初始化观测",
    read: (report) => report?.performance?.initializationObservedMs?.coldDocuments?.p95,
  },
  {
    name: "热缓存初始化观测",
    read: (report) => report?.performance?.initializationObservedMs?.warmCacheReloads?.p95,
  },
  { name: "脚本执行", read: (report) => report?.performance?.scriptExecutionMs?.p95 },
  { name: "V8 编译", read: (report) => report?.performance?.v8CompileMs?.p95 },
  { name: "同步输入", read: (report) => report?.performance?.inputSyncMs?.p95 },
  { name: "稳定内存", read: (report) => report?.performance?.memory?.stableHeapBytes?.p95 },
];

function nonnegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function readMetric(metric, report, label) {
  const value = metric.read(report);
  if (!nonnegativeFinite(value)) {
    throw new Error(`${label}的${metric.name} P95 必须是有限非负数字`);
  }
  return value;
}

function validateInitializationSamples(report, label) {
  const initialization = report?.performance?.initializationObservedMs;
  const raw = initialization?.rawSamples;
  if (
    !Array.isArray(raw) || raw.length !== 60 || !raw.every(nonnegativeFinite) ||
    initialization?.coldDocuments?.samples !== 30 ||
    initialization?.warmCacheReloads?.samples !== 30
  ) {
    throw new Error(`${label}必须包含完整的 30 个冷文档和 30 个热缓存原始样本`);
  }
  for (
    const [summary, samples] of [
      [initialization.coldDocuments, raw.slice(0, 30)],
      [initialization.warmCacheReloads, raw.slice(30)],
    ]
  ) {
    const p95 = samples.sort((a, b) => a - b)[28];
    if (!nonnegativeFinite(summary.p95) || summary.p95 !== p95) {
      throw new Error(`${label}的冷/热 P95 与原始样本不一致`);
    }
  }
}

// 三份报告必须来自同一旧版的独立成功采样，避免把不完整或混用的记录当成基线。
export function validateRuntimeBaselines(baselines) {
  if (!Array.isArray(baselines) || baselines.length !== 3) {
    throw new Error("分组性能基线必须包含三份冻结报告");
  }
  const profiles = new Set();
  let protocol;
  let browser;
  let extensionPath;
  for (const [index, baseline] of baselines.entries()) {
    const label = `第 ${index + 1} 份冻结报告`;
    if (baseline?.status !== "passed" || baseline?.baseline !== true || baseline?.canary === true) {
      throw new Error(`${label}不是成功的冻结旧版报告`);
    }
    if (typeof baseline.profile !== "string" || !path.isAbsolute(baseline.profile)) {
      throw new Error(`${label}缺少有效的独立 profile 路径`);
    }
    const profile = path.normalize(baseline.profile);
    if (profiles.has(profile)) throw new Error("冻结报告的 profile 必须各不相同");
    profiles.add(profile);
    if (
      typeof baseline.browser !== "string" || !baseline.browser.trim() ||
      typeof baseline.performance?.protocol !== "string" ||
      !baseline.performance.protocol.trim() || typeof baseline.extensionPath !== "string" ||
      !baseline.extensionPath.trim()
    ) {
      throw new Error(`${label}缺少浏览器、协议或冻结旧版路径`);
    }
    if (index === 0) {
      protocol = baseline.performance.protocol;
      browser = baseline.browser;
      extensionPath = path.normalize(baseline.extensionPath);
    } else if (
      baseline.performance.protocol !== protocol || baseline.browser !== browser ||
      path.normalize(baseline.extensionPath) !== extensionPath
    ) {
      throw new Error("冻结报告的协议、浏览器和旧版路径必须一致");
    }
    validateInitializationSamples(baseline, label);
    for (const metric of metrics) readMetric(metric, baseline, label);
  }
}

export function compareRuntimePerformance(current, baselines) {
  if (!Array.isArray(baselines) || ![1, 3].includes(baselines.length)) {
    throw new Error("性能比较需要一份旧版报告或三份分组冻结报告");
  }
  if (baselines.length === 3) {
    validateRuntimeBaselines(baselines);
    validateInitializationSamples(current, "候选报告");
    if (
      typeof current?.profile !== "string" || !path.isAbsolute(current.profile) ||
      baselines.some((baseline) =>
        path.normalize(baseline.profile) === path.normalize(current.profile)
      )
    ) {
      throw new Error("候选报告必须使用不同于各冻结报告的独立 profile");
    }
    if (current.browser !== baselines[0].browser) {
      throw new Error("候选与冻结报告的浏览器必须一致");
    }
  }
  const protocol = current?.performance?.protocol;
  if (
    typeof protocol !== "string" || !protocol.trim() ||
    baselines.some((baseline) => baseline?.performance?.protocol !== protocol)
  ) {
    throw new Error("旧新性能测量协议必须一致");
  }
  return metrics.map((metric) => {
    const measured = readMetric(metric, current, "候选报告");
    const baselineValues = baselines.map((baseline, index) =>
      readMetric(metric, baseline, `第 ${index + 1} 份旧版报告`)
    );
    const previous = [...baselineValues].sort((a, b) =>
      a - b
    )[Math.floor(baselineValues.length / 2)];
    const ratio = previous === 0 ? null : (measured / previous - 1) * 100;
    return {
      name: metric.name,
      current: measured,
      previous,
      regressionPercent: Number.isFinite(ratio) ? ratio : null,
      passed: metric.name === "稳定内存"
        ? measured <= previous * 1.25
        : measured <= Math.max(previous * 1.25, .25),
      baselineValues,
    };
  });
}
