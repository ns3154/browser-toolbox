// SPDX-License-Identifier: GPL-3.0-or-later
// 原报告含机器路径、错误和调试信息。随候选包仅公开校验过的标识、计数与固定专项名。
const headedChecks = {
  vomnibar: "导航与补全",
  marks: "标记",
  ui: "共享界面",
  help: "帮助页",
  settings: "设置",
  new_tab: "新标签页",
};

export function publicVerification(report) {
  if (!Array.isArray(report.stages) || !report.stages.length) throw new Error("缺少验证阶段");
  const counts = { passed: 0, failed: 0, skipped: 0 };
  const skipped = {};
  for (const { status, reason } of report.stages) {
    if (typeof status !== "string" || !Object.hasOwn(counts, status)) {
      throw new Error("验证阶段状态无效");
    }
    counts[status]++;
    if (status !== "skipped") continue;
    const match = /^按用户要求不启动有头专项：tests\/e2e\/canary\/e2e_([a-z_]+)_canary\.js$/.exec(reason);
    const label = reason === "本次改动未涉及"
      ? "按改动范围排除"
      : match && Object.hasOwn(headedChecks, match[1])
      ? `有界面对照 · ${headedChecks[match[1]]}`
      : "其他未执行阶段";
    skipped[label] = (skipped[label] || 0) + 1;
  }
  const status = counts.failed ? "failed" : counts.skipped ? "partial" : "passed";
  if (status !== report.status) throw new Error("报告状态与验证阶段不符");
  const store = report.artifacts?.artifacts?.find((item) => item.kind === "chrome-store");
  if (
    typeof report.commit !== "string" || !/^[a-f0-9]{40}$/.test(report.commit) ||
    (status !== "failed" &&
      (typeof store?.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(store.sha256)))
  ) throw new Error("缺少有效的提交或候选包摘要");
  const scope = report.scope;
  if (scope !== undefined && !["full", "targeted", "basic"].includes(scope)) {
    throw new Error("验证范围无效");
  }
  if ((scope === "targeted" || scope === "basic") && status === "passed") {
    throw new Error("局部验证不能标为全量通过");
  }
  return {
    ...(scope ? { scope } : {}),
    commit: report.commit,
    status,
    counts,
    skipped,
    ...(status === "failed" ? {} : { sha256: store.sha256 }),
  };
}

if (import.meta.main) {
  const [input, output, summary, outputs] = Deno.args;
  const result = publicVerification(JSON.parse(await Deno.readTextFile(input)));
  const { status, counts, skipped } = result;
  const title = { passed: "自动化全部通过", partial: "仅完成部分验证", failed: "验证失败" }[status];
  const mode = { full: "全量无头验证", targeted: "按改动验证", basic: "基础验证" }[result.scope];
  const line = `${
    mode ? mode + " · " : ""
  }${title}（${status}），${counts.passed} 项通过，${counts.failed} 项失败，${counts.skipped} 项跳过`;
  const details = Object.entries(skipped).map(([label, number]) => `- ${label}，跳过 ${number} 项`);
  await Deno.writeTextFile(output, JSON.stringify(result, null, 2) + "\n");
  await Deno.writeTextFile(summary, [`### ${line}`, "", ...details, ""].join("\n"), {
    append: true,
  });
  await Deno.writeTextFile(outputs, `status=${status}\n`, { append: true });
  if (status === "partial") console.log(`::warning::${line}`);
  if (status === "failed") Deno.exit(1);
}
