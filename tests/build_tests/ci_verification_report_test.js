// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { publicVerification } from "../../scripts/ci/ci_verification_report.js";
import { parse } from "../../vendor/yaml.js";

const commit = "a".repeat(40);
const sha256 = "b".repeat(64);
const artifacts = { artifacts: [{ kind: "chrome-store", sha256, file: "私有路径" }] };
const passed = { status: "passed", name: "不随包输出" };
const skipped = {
  status: "skipped",
  reason: "按用户要求不启动有头专项：tests/e2e/canary/e2e_ui_canary.js",
};

Deno.test("CI 候选包标注验证状态，随包只保存压缩包、校验值和精简报告", async () => {
  const workflow = new URL("../../.github/workflows/verify.yml", import.meta.url);
  const { steps } = parse(await Deno.readTextFile(workflow)).jobs.verify;
  const scope = steps.find((item) => item.id === "scope");
  const upload = steps.find((item) => item.uses?.startsWith("actions/upload-artifact@"));
  assert.match(scope.run, /scripts\/ci\/ci_verification_report\.js/);
  assert.match(scope.run, /browser-toolbox-store\/verification\.json/);
  assert.match(upload.with.name, /steps\.scope\.outputs\.status/);
  assert.deepEqual(
    upload.with.path.trim().split("\n"),
    ["*.zip", "*.zip.sha256", "verification.json"].map((file) =>
      "${{ runner.temp }}/browser-toolbox-store/" + file
    ),
  );
});

Deno.test("CI 摘要按实际阶段计数，不复制原始路径、自由文本或调试数据", () => {
  const result = publicVerification({
    commit,
    artifacts,
    status: "partial",
    browser: { executable: "私有路径" },
    stages: [passed, skipped, skipped, { status: "skipped", reason: "私有诊断" }],
  });
  assert.deepEqual(result, {
    commit,
    sha256,
    status: "partial",
    counts: { passed: 1, failed: 0, skipped: 3 },
    skipped: { "有界面对照 · 共享界面": 2, "其他未执行阶段": 1 },
  });
});

Deno.test("CI 摘要保留失败优先级，拒绝把未完成或有跳过项的检查标为全部通过", () => {
  const report = { commit, artifacts, status: "passed", stages: [passed] };
  assert.equal(publicVerification(report).status, "passed");
  assert.throws(
    () => publicVerification({ ...report, stages: [passed, skipped] }),
    /状态与验证阶段不符/,
  );
  assert.throws(() => publicVerification({ ...report, stages: [] }), /缺少验证阶段/);
  assert.throws(() => publicVerification({ ...report, commit: "私有路径" }), /提交或候选包摘要/);
  assert.throws(() => publicVerification({ ...report, artifacts: null }), /提交或候选包摘要/);
  const failed = publicVerification({
    status: "failed",
    commit,
    stages: [skipped, { status: "failed", error: "私有路径" }],
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.counts.failed, 1);
  assert.equal("sha256" in failed, false);
  assert(!JSON.stringify(failed).includes("私有路径"));
});
