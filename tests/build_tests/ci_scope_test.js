// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { join } from "node:path";
import { parse } from "../../vendor/yaml.js";
import { changedE2e, selectE2e } from "../../scripts/ci/ci_scope.js";
import { publicVerification } from "../../scripts/ci/ci_verification_report.js";
import { verifyScope } from "../../scripts/ci/ci_preflight.js";

const commit = "a".repeat(40);
const scripts = (...ids) => new Set(ids.map((id) => id === "studio" ? "tests/e2e/studio/e2e_studio.js" : `tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`));
const tabAndQr = scripts(
  "quick_tools",
  "local_tools",
  "tab_management",
  "tab_organization",
  "markdown",
  "markdown_editor",
  "tab_full_text_search",
  "smart_selection_handoff",
  "browser_toolbox",
);
const workflow = parse(
  Deno.readTextFileSync(new URL("../../.github/workflows/verify.yml", import.meta.url)),
);

Deno.test("仅文档或单测保留基础阶段，混合业务变更取并集并去重", () => {
  assert.deepEqual(
    selectE2e(["pages/tools/qr_workspace.css"]),
    scripts("quick_tools", "local_tools"),
  );
  assert.deepEqual(
    selectE2e(["README.md", "docs/permissions.md", "tests/unit_tests/a_test.js"]),
    scripts(),
  );
  assert.deepEqual(
    selectE2e([
      "pages/tools/qr_worker.js",
      "pages/tools/json_tree.css",
      "pages/tab_list/workspace.js",
    ]),
    tabAndQr,
  );
  assert.deepEqual(
    selectE2e(["content_scripts/mouse/gesture_session.js"]),
    scripts("browser_toolbox", "super_drag_resize", "super_drag_image_pan", "super_drag_feedback"),
  );
  for (
    const file of [
      "pages/smart_selection/smart_selection_page.js",
      "background_scripts/browser_toolbox/tabs/tab_full_text_draft.js",
    ]
  ) {
    const set = selectE2e([file]);
    for (
      const script of scripts(
        "smart_selection_handoff",
        "selection_clips",
        "tab_full_text_performance",
        "markdown_editor",
      )
    ) {
      assert(set.has(script));
    }
  }
  assert(selectE2e(["pages/tools/markdown/templates.js"]).has("tests/e2e/core/e2e_markdown_templates.js"));
  assert(
    selectE2e(["content_scripts/browser_toolbox/page_actions/page_actions.js"]).has(
      "tests/e2e/core/e2e_page_actions.js",
    ),
  );
});

Deno.test("未知路径、共享依赖、工作流和缺失基准均退回全量", async () => {
  assert.equal(selectE2e([]), null);
  for (
    const file of [
      "manifest.json",
      "scripts/ci/verify.js",
      ".github/workflows/verify.yml",
      "lib/browser_toolbox/runtime/runtime_plan.js",
      "new.js",
      "pages/tools/tool_loader.js",
    ]
  ) {
    assert.equal(selectE2e(["pages/tools/time_tool.js", file]), null);
  }
  for (const base of ["", "0".repeat(40), "--all", commit]) {
    assert.equal(await changedE2e(base), null);
  }
});

Deno.test("Git 差异覆盖多次提交、删除、含换行文件名和跨模块改名", async () => {
  const cwd = await Deno.makeTempDir();
  try {
    const git = async (...args) => {
      const result = await new Deno.Command("git", {
        args: [
          "-c",
          "user.name=CI",
          "-c",
          "user.email=ci@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        cwd,
      }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      return new TextDecoder().decode(result.stdout).trim();
    };
    await git("init", "-q");
    await Deno.mkdir(join(cwd, "pages/tools"), { recursive: true });
    const file = join(cwd, "pages/tools/qr_tool.js");
    await Deno.writeTextFile(file, "1");
    await git("add", ".");
    await git("commit", "-qm", "fixture");
    const base = await git("rev-parse", "HEAD");
    assert.equal(await changedE2e(base, cwd), null);
    await Deno.mkdir(join(cwd, "pages/tab_list"), { recursive: true });
    await Deno.rename(file, join(cwd, "pages/tab_list/tab_list.js"));
    await git("add", "-A");
    await git("commit", "-qm", "rename");
    await Deno.writeTextFile(join(cwd, "README.md"), "2");
    await git("add", ".");
    await git("commit", "-qm", "docs");
    assert.deepEqual(
      await changedE2e(base, cwd),
      tabAndQr,
    );
    await Deno.writeTextFile(join(cwd, "README.md\nCHANGELOG.md"), "3");
    await git("add", ".");
    await git("commit", "-qm", "ambiguous");
    assert.equal(await changedE2e(base, cwd), null);
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test("局部摘要标明按改动排除，不能用于发版或误报全部通过", () => {
  const report = {
    scope: "targeted",
    commit,
    status: "partial",
    artifacts: { commit, artifacts: [{ kind: "chrome-store", sha256: "b".repeat(64) }] },
    stages: [{ name: "单元测试", status: "passed" }, {
      name: "快捷工具 E2E",
      status: "skipped",
      reason: "本次改动未涉及",
    }],
  };
  assert.equal(publicVerification(report).skipped["按改动范围排除"], 1);
  assert.throws(() => verifyScope(report, commit), /要求全量/);
  assert.throws(
    () => publicVerification({ ...report, status: "passed", stages: report.stages.slice(0, 1) }),
    /局部验证/,
  );
});

Deno.test("工作流只跳过重复的定时验证，标签和商店包始终走全量", async () => {
  assert.deepEqual(workflow.on.push.tags, ["v*"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.mode.default, "full");
  assert(workflow.on.schedule.length);
  const plan = workflow.jobs.plan.steps[0].run;
  const run = workflow.jobs.verify.steps.find((s) => s.id === "verify").run;
  const dir = await Deno.makeTempDir();
  try {
    const check = async (event, ref, env = {}) => {
      const cmd = new Deno.Command("bash", {
        args: [
          "-e",
          "-c",
          `
          gh() { echo "$PREVIOUS"; }
          git() { echo "$PREVIOUS"; }
          xvfb-run() { printf '%s\\n' "$@"; }
          : > "$GITHUB_OUTPUT"
          ${plan}
          if grep -q '^skip=true' "$GITHUB_OUTPUT"; then echo skipped; exit; fi
          BASE=$(sed -n 's/^base=//p' "$GITHUB_OUTPUT")
          KEEP_STORE_PACKAGE="$STORE"
          ${run}
        `,
        ],
        env: {
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          GITHUB_SHA: commit,
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_REPOSITORY: "fixture/repo",
          GITHUB_REF_TYPE: ref.startsWith("refs/tags/") ? "tag" : "branch",
          GITHUB_OUTPUT: join(dir, "out"),
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
          RUNNER_TEMP: dir,
          PREVIOUS: commit,
          STORE: "false",
          ...env,
        },
      });
      const result = await cmd.output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      return new TextDecoder().decode(result.stdout).trim();
    };
    const main = "refs/heads/main";
    assert.match(await check("push", main), new RegExp("--changed-since\\n" + commit));
    assert.match(await check("push", main, { PREVIOUS: "" }), /--require-full/);
    assert.match(
      await check("pull_request", "refs/pull/1/merge", { PR_BASE: commit }),
      /--changed-since/,
    );
    assert.equal(await check("schedule", main), "skipped");
    assert.match(await check("schedule", main, { GITHUB_RUN_ATTEMPT: "2" }), /--require-full/);
    assert.match(await check("schedule", main, { PREVIOUS: "b".repeat(40) }), /--require-full/);
    assert.match(await check("push", "refs/tags/v1.2.3"), /--require-full/);
    assert.match(await check("workflow_dispatch", main, { MODE: "auto" }), /--changed-since/);
    assert.match(
      await check("workflow_dispatch", "refs/tags/v1.2.3", { MODE: "auto" }),
      /--require-full/,
    );
    assert.match(
      await check("workflow_dispatch", main, { MODE: "auto", STORE: "true" }),
      /--require-full\n--store-zip-output/,
    );
    assert.match(await check("workflow_dispatch", main, { MODE: "full" }), /--require-full/);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
