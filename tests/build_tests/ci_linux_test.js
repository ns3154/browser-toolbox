// SPDX-License-Identifier: GPL-3.0-or-later
// 仅使用合成工作区、模拟的输出流和现有验证契约。单测不启动 Docker、Git 或浏览器。
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkPlatform,
  copySources,
  dockerArgs,
  evidencePath,
  localEndpoint,
  parseArgs,
  readContainer,
  reserveReport,
  sanitize,
  saveEvidence,
  sourceCandidate,
  validatePolicy,
  verifyScope,
} from "../../scripts/ci/ci_linux.js";
import { browserDigest } from "../../scripts/ci/ci_linux/prepare_seccomp.js";
import {
  checkEnvironment,
  checkGeometry,
  collectEvidence,
  eventPrefix,
  readDisplay,
  selectTar,
  targetFor,
  verifyCommandOptions,
} from "../../scripts/ci/ci_linux/runner.js";
import {
  headed,
  redact,
  redactLogIds,
  requiredChecks,
  validateLinuxTarget,
} from "../../scripts/ci/ci_preflight.js";
import { assertRuntimeEvidence } from "../../scripts/ci/ci_runtime_evidence.js";
import { createRuntimeSamples } from "../fixtures/ci_runtime_samples.js";
import contracts from "../fixtures/runtime_compat_contracts.json" with { type: "json" };
import { createVerifyDetails, fixtureChecks } from "./ci_preflight_test.js";

const commit = "a".repeat(40);
const history = {
  HEAD: commit,
  [contracts.baselineCommit]: contracts.baselineCommit,
  "0603cf00": "0603cf00" + "b".repeat(32),
  "v0.1.16": "c".repeat(40),
};
const policy = fileURLToPath(
  new URL(
    "../../local-development/tracking/preflight/linux/policy/moby-browser.json",
    import.meta.url,
  ),
);
const env = {
  linuxTarget: "ci-amd64-152",
  os: "ubuntu",
  release: "26.04",
  arch: "x86_64",
  kernelArch: "x86_64",
  deno: "2.9.5",
  chrome: "Google Chrome for Testing 152.0.7977.64",
  display: "1920x1080x24",
};
const arm = {
  ...env,
  linuxTarget: "native-arm64-153",
  arch: "aarch64",
  kernelArch: "aarch64",
  chrome: "Google Chrome for Testing 153.0.8010.52",
};
const armPlatform = {
  host: "darwin/aarch64",
  hostKernelArch: "arm64",
  engine: "linux/arm64",
  platform: "linux/arm64",
  image: "browser-toolbox-ci:ubuntu26.04-arm64-153",
  imageId: "sha256:" + "1".repeat(64),
};
const box = { outerWidth: 1440, outerHeight: 1100, innerWidth: 1280, innerHeight: 900 };
const sampleFolder = "browser-toolbox-runtime-1234abcd";
const runtime = sampleFolder + "/plan-1-runtime.json";

async function temporary(test) {
  const dir = await Deno.makeTempDir({ prefix: "browser-toolbox-ci-linux-test-" });
  try {
    await test(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

function verified() {
  const stages = requiredChecks.map((name) =>
    headed.has(name)
      ? {
        name,
        status: "skipped",
        reason: `按用户要求不启动有头专项：tests/e2e/canary/e2e_${headed.get(name)}_canary.js`,
      }
      : { name, status: "passed", durationMs: 1 }
  );
  return {
    commit,
    dirty: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:10:00.000Z",
    status: "partial",
    stages,
    browser: { version: env.chrome },
    artifacts: {
      commit,
      workingTreeDirty: true,
      artifacts: [{ kind: "chrome-store", sha256: "a".repeat(64) }],
    },
  };
}

Deno.test("Linux 入口只接受完整验证或显式探针及绝对报告路径", () => {
  const file = join(Deno.cwd(), "local-development", "tracking", "preflight", "linux", "run.json");
  assert.deepEqual(parseArgs(["--report", file]), { file, mode: "verify" });
  assert.deepEqual(parseArgs(["--probe-only", "--report", file]), { file, mode: "probe" });
  for (
    const args of [
      [],
      ["--report"],
      ["--report", "relative.json"],
      ["--report", file + ".txt"],
      ["--report", file, "--report", file],
      ["--report", file, "--skip-e2e"],
      ["--probe-only", "--probe-only", "--report", file],
    ]
  ) assert.throws(() => parseArgs(args));
});

Deno.test("Docker 只用本机镜像、无外网、只读快照和非特权 runner，不沿用浏览器会话", () => {
  assert.equal(localEndpoint("unix:///runtime/test.sock"), "unix:///runtime/test.sock");
  for (const endpoint of ["ssh://remote", "tcp://remote", "http://remote", "unix://host/a"]) {
    assert.throws(() => localEndpoint(endpoint));
  }
  const options = {
    input: "/tmp/input",
    commit,
    mode: "verify",
    imageId: "sha256:" + "b".repeat(64),
  };
  const args = dockerArgs(options);
  for (
    const arg of [
      "--rm",
      "--pull=never",
      "--platform=linux/amd64",
      "--user=runner",
      "--network=none",
      "--cap-drop=ALL",
      "no-new-privileges",
      "BROWSER_TOOLBOX_E2E_HEADLESS=true",
      "BROWSER_TOOLBOX_E2E_BROWSER_URL=",
      "BROWSER_TOOLBOX_ALLOW_HEADED_TESTS=false",
    ]
  ) assert(args.includes(arg), arg);
  assert.deepEqual(args.filter((arg) => arg.includes("type=")), [
    "type=bind,source=/tmp/input,target=/snapshot,readonly",
  ]);
  assert.match(args.join(" "), /xvfb-run .*1920x1080x24/);
  const shell = args[args.indexOf("-euc") + 1];
  assert.match(shell, /timeout -k 5s 40m xvfb-run[^\n]*\|\| runCode=\$\?/);
  assert.match(shell, /if \[ "\$3" = verify \][\s\S]*--collect[\s\S]*exit "\$runCode"/);
  assert(!shell.includes("exec timeout"));
  assert.doesNotMatch(args.join(" "), /privileged|seccomp=|docker\.sock|--skip-e2e|--cap-add/);
  assert.deepEqual(args.slice(-2), [commit, "verify"]);
  assert(args.includes("BROWSER_TOOLBOX_CI_LINUX_TARGET=ci-amd64-152"));
  const native = dockerArgs({ ...options, linuxTarget: arm.linuxTarget });
  assert(native.includes("--platform=linux/arm64"));
  assert(native.includes("BROWSER_TOOLBOX_CI_LINUX_TARGET=native-arm64-153"));
  assert.deepEqual(native.slice(-3), [arm.linuxTarget, commit, "verify"]);
  assert(!native.some((arg) => arg.includes("amd64")));
  const probe = dockerArgs({ ...options, policy, mode: "probe" });
  assert(probe.includes("seccomp=" + policy));
  assert.equal(probe.at(-1), "probe");
  assert.throws(() => dockerArgs({ ...options, input: "/tmp/a,readonly=false" }));
});

Deno.test("只有转译 amd64 使用 bsdtar，两种原生目标保持 GNU tar 且无失败回退", async () => {
  const marker = "BROWSER_TOOLBOX_CI_TRANSLATED_AMD64";
  const options = {
    input: "/tmp/input",
    commit,
    mode: "verify",
    imageId: "sha256:" + "1".repeat(64),
  };
  const bsd = "bsdtar 3.8.5 - libarchive 3.8.5";
  const gnu = "tar (GNU tar) 1.35";
  for (
    const [linuxTarget, translated, useBsd] of [
      [env.linuxTarget, true, true],
      [env.linuxTarget, false, false],
      [env.linuxTarget, "true", false],
      [arm.linuxTarget, false, false],
      [arm.linuxTarget, true, false],
    ]
  ) {
    const args = dockerArgs({ ...options, linuxTarget, translated });
    const flags = args.filter((arg) => arg.startsWith(marker));
    assert.deepEqual(flags, useBsd ? [marker + "=true"] : []);
    let calls = 0;
    const run = (line) => {
      const vars = new Map([["PATH", "/usr/bin"], ...flags.map((arg) => arg.split("="))]);
      return selectTar(linuxTarget, vars, (command, args) => {
        calls++;
        assert.equal(vars.get("PATH"), useBsd ? "/opt/translated-bin:/usr/bin" : "/usr/bin");
        assert.deepEqual([command, ...args], ["tar", "--version"]);
        return line + "\n其他版本说明";
      });
    };
    await assert.rejects(run(useBsd ? gnu : bsd), /归档工具不符/);
    assert.equal(calls, 1);
    const expected = useBsd ? bsd : gnu;
    assert.equal(await run(expected), expected);
  }
  await assert.rejects(selectTar(arm.linuxTarget, new Map([[marker, "true"]])), /仅适用于/);
});

Deno.test("默认目标与额外原生目标独立，拒绝空值、未知值和镜像混用", () => {
  assert.deepEqual(targetFor(), targetFor("ci-amd64-152"));
  assert.equal(targetFor().image, "browser-toolbox-ci:ubuntu26.04-amd64");
  assert.equal(targetFor(arm.linuxTarget).image, armPlatform.image);
  for (const bad of ["", "arm64", "native-arm64-152", "ci-amd64-153", "auto", null]) {
    assert.throws(() => targetFor(bad));
  }
  const translated = { ...armPlatform, image: targetFor().image, platform: "linux/amd64" };
  assert.equal(checkPlatform(env.linuxTarget, translated), true);
  assert.equal(
    checkPlatform(env.linuxTarget, {
      ...translated,
      host: "linux/x86_64",
      hostKernelArch: "x86_64",
      engine: "linux/amd64",
    }),
    false,
  );
  assert.throws(() => checkPlatform(env.linuxTarget, armPlatform));
  assert.throws(() => checkPlatform(arm.linuxTarget, translated));
});

Deno.test("原生对照逐项核对宿主、引擎、镜像、容器 uname、Deno 和 CFT", () => {
  assert.equal(checkPlatform(arm.linuxTarget, armPlatform), false);
  assert.equal(
    checkPlatform(arm.linuxTarget, {
      ...armPlatform,
      host: "linux/aarch64",
      hostKernelArch: "aarch64",
    }),
    false,
  );
  for (
    const patch of [
      { host: "darwin/x86_64" },
      { hostKernelArch: "x86_64" },
      { engine: "linux/amd64" },
      { platform: "linux/amd64" },
      { image: targetFor().image },
      { imageId: "not-an-image" },
    ]
  ) assert.throws(() => checkPlatform(arm.linuxTarget, { ...armPlatform, ...patch }));
  checkEnvironment(arm, arm.linuxTarget);
  assert.throws(() => checkEnvironment(arm));
  for (
    const patch of [
      { linuxTarget: env.linuxTarget },
      { arch: env.arch },
      { kernelArch: env.kernelArch },
      { deno: "2.9.4" },
      { chrome: env.chrome },
      { chrome: arm.chrome + " beta" },
      { chrome: "Chromium 153.0.8010.52" },
    ]
  ) assert.throws(() => checkEnvironment({ ...arm, ...patch }, arm.linuxTarget));
  const data = {
    linuxTarget: arm.linuxTarget,
    platform: { ...armPlatform, translated: false },
    environment: arm,
  };
  validateLinuxTarget(data, arm.linuxTarget);
  assert.throws(() => validateLinuxTarget(data, env.linuxTarget));
});

Deno.test("seccomp 只认固定预检目录下的策略和生成器的唯一摘要", () => {
  validatePolicy(policy, browserDigest);
  for (
    const file of [
      "unconfined",
      "moby-browser.json",
      policy + ".other",
      policy.replace(join("tracking", "preflight"), join("archive", "run")),
    ]
  ) {
    assert.throws(
      () => validatePolicy(file, browserDigest),
      /local-development\/tracking\/preflight\/linux\/policy\/moby-browser\.json/,
    );
  }
  assert.throws(() => validatePolicy(policy, "f".repeat(64)));
});

Deno.test("当前工作区快照保留实际内容、未跟踪文件和删除，拒绝链接与用户配置", async () => {
  for (
    const file of [
      ".git/config",
      ".env",
      "a.key",
      "graphify-out/graph.json",
      "AGENTS.md",
      ".codex/hooks.json",
      "local-development/credentials.json",
      "dist/archive.zip",
      "node_modules/a.js",
    ]
  ) assert.equal(sourceCandidate(file), false, file);
  for (
    const file of [
      "../escape",
      "/etc/passwd",
      "script\n.js",
      ".npmrc",
      "Default/Login Data",
      "Default/Cookies",
      "pages/Default/Preferences",
      "lib/DevToolsActivePort",
      "lib/.github/workflows/config.yml",
      "credentials.json",
      ".ssh/key",
      "Profile 2/Preferences",
    ]
  ) assert.throws(() => sourceCandidate(file), file);
  await temporary(async (dir) => {
    const tree = join(dir, "tree");
    await Deno.mkdir(tree);
    const files = ["a.js", "b.js", "deleted.js", "a.js", "ignored.pem", ".git/config"];
    await Deno.writeTextFile(join(tree, "a.js"), "修改后的文件");
    await Deno.writeTextFile(join(tree, "b.js"), "新增");
    await Deno.writeTextFile(join(tree, "ignored.pem"), "合成");
    const out = join(dir, "input");
    const first = await copySources(tree, out, files);
    assert.equal(first.files, 2);
    assert.match(first.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual([...Deno.readDirSync(out)].map((item) => item.name).sort(), ["a.js", "b.js"]);
    assert.equal(await Deno.readTextFile(join(out, "a.js")), "修改后的文件");
    assert.deepEqual(await copySources(tree, join(dir, "other"), [...files].reverse()), first);
    await Deno.writeTextFile(join(tree, "a.js"), "后来修改");
    assert.notEqual((await copySources(tree, join(dir, "changed"), files)).sha256, first.sha256);
    await Deno.symlink(join(tree, "a.js"), join(tree, "symlink"));
    await Deno.symlink(out, join(tree, "alias"));
    for (const file of ["symlink", "alias/a.js"]) {
      await assert.rejects(copySources(tree, join(dir, "invalid"), [file]), /链接/);
    }
  });
});

Deno.test("仅写指定报告与证据目录，不覆盖旧结果，不接受容器路径穿越", async () => {
  await temporary(async (dir) => {
    const base = join(dir, "local-development", "tracking", "preflight");
    const file = join(base, "linux", "run.json");
    const logs = await reserveReport(file, dir);
    await assert.rejects(reserveReport(file, dir), /覆盖/);
    await assert.rejects(reserveReport(join(dir, "other.json"), dir), /报告路径/);
    for (const outside of [join(dir, "local-development", "archive", "run"), base + "-old"]) {
      await assert.rejects(
        reserveReport(join(outside, "linux", "run.json"), dir),
        /local-development\/tracking\/preflight\//,
      );
      await assert.rejects(Deno.lstat(outside), Deno.errors.NotFound);
    }
    const existing = join(base, "past.json");
    await Deno.writeTextFile(existing, "原报告");
    await assert.rejects(reserveReport(existing, dir), /覆盖/);
    assert.equal(await Deno.readTextFile(existing), "原报告");
    await Deno.symlink(dir, join(base, "alias"));
    await assert.rejects(reserveReport(join(base, "alias", "other.json"), dir), /链接/);
    for (const name of ["../verify.json", "/verify.json", "verify-../test.json", ".git/config"]) {
      assert.throws(() => evidencePath(name));
    }
    saveEvidence(logs, runtime, { status: "failed" });
    assert.throws(() => saveEvidence(logs, runtime, { status: "passed" }));
    assert.equal(JSON.parse(await Deno.readTextFile(join(logs, runtime))).status, "failed");
  });
});

Deno.test("Xvfb 实际色深、工具版本、首次宽高缺一不可，正常临界值保留", () => {
  const info =
    "\n  dimensions:    1920x1080 pixels (508x286 millimeters)\n  depth of root window: 24 planes\n";
  assert.equal(readDisplay(info), env.display);
  assert.throws(() => readDisplay("1920x1080x24"));
  checkEnvironment(env);
  for (
    const field of [
      "linuxTarget",
      "os",
      "release",
      "arch",
      "kernelArch",
      "deno",
      "chrome",
      "display",
    ]
  ) {
    assert.throws(() => checkEnvironment({ ...env, [field]: "wrong" }));
  }
  checkGeometry({ ...box, outerWidth: 1280, outerHeight: 900 });
  for (const patch of [{ outerWidth: 1279 }, { outerHeight: 899 }, { innerHeight: 899 }]) {
    assert.throws(() => checkGeometry({ ...box, ...patch }));
  }
});

Deno.test("Linux 正式验证直接禁用 CDP 重试并继承无头环境", () => {
  const file = "/tmp/ci-linux/verify.json";
  const options = verifyCommandOptions(file);
  assert.deepEqual(options.args, ["run", "--frozen", "-A", "scripts/ci/verify.js", "--report", file]);
  assert.deepEqual(options.env, { BROWSER_TOOLBOX_VERIFY_NO_RETRY: "true" });
  assert(!options.clearEnv);
});

Deno.test("Linux 汇总只接受原 14 项有头跳过，拒绝重试、缺项、错提交和失败", () => {
  const valid = verified();
  assert.equal(verifyScope(valid, commit).counts.skipped, 14);
  assert.throws(() => verifyScope(valid, "b".repeat(40)));
  const allPassed = {
    ...valid,
    status: "passed",
    stages: valid.stages.map(({ name }) => ({ name, status: "passed", durationMs: 1 })),
  };
  assert.throws(() => verifyScope(allPassed, commit), /有头跳过范围不符/);
  const skipped = valid.stages.findIndex((stage) => stage.status === "skipped");
  for (
    const mutate of [
      (report) => report.stages[skipped].reason = "用户指定 --skip-e2e",
      (report) => report.stages[skipped].name = "冒名专项",
      (report) => report.stages.splice(skipped, 1),
      (report) => report.stages.splice(0, 1),
      (report) => report.stages[0].retries = 1,
      (report) => report.stages[0].retryReason = "CDP 连接断开",
      (report) => report.stages[0].runtimeFirstAttemptReport = runtime,
      (report) => report.stages[0].status = "failed",
      (report) => report.stages.push(report.stages[0]),
      (report) => report.status = "passed",
    ]
  ) {
    const report = verified();
    mutate(report);
    assert.throws(() => verifyScope(report, commit));
  }
});

Deno.test("日志不记宿主用户名、临时路径、调试地址或凭据", () => {
  const input = [
    "/Users/example/worktree /home/example/test /tmp/unique-test-path",
    "ws://127.0.0.1:12345/devtools/browser/unique-id localhost:12345",
    "Authorization: Bearer secret-data",
    "Cookie: secret-data",
    "token=secret-data",
    "窗口尺寸 1280×900",
  ].join("\n");
  const clean = sanitize(input);
  assert.doesNotMatch(clean, /example|unique|devtools|12345|secret-data/);
  assert.match(clean, /1280×900/);
});

Deno.test("普通日志隐藏独立扩展编号，完整摘要、原始采样和结构化证据保持原样", () => {
  const id = "abcdefghijklmnop".repeat(2);
  const summary = "a".repeat(64);
  const text = "扩展 " + id + "，" + id + " 33.9 " + summary;
  for (const process of [redact, sanitize]) {
    assert.equal(redactLogIds(process(text)), "扩展 [扩展编号]，[扩展编号] 33.9 " + summary);
    const evidence = { name: id, sha256: summary, durationMs: 33.9 };
    assert.deepEqual(JSON.parse(process(JSON.stringify(evidence))), evidence);
  }
});

Deno.test("本机与容器均清理嵌套凭据及带引号的日志，保留可复核的非敏感字段", () => {
  const marker = "SYNTHETIC_PRIVATE_VALUE";
  const sample = {
    credentials: { name: marker, password: marker },
    cookies: [{ value: marker }],
    details: JSON.stringify({ token: marker, durationMs: 75 }),
    context: { browserPid: 123456, extensionId: marker, userDataDir: marker },
    checks: [{ name: "令牌撤销", tokenRevoked: true, durationMs: 12 }],
    profile: "/isolated/profiles/" + "a".repeat(64),
  };
  for (const filter of [redact, sanitize]) {
    const result = filter(JSON.stringify(sample, null, 2));
    assert(!result.includes(marker));
    const data = JSON.parse(result);
    assert.equal(data.context.browserPid, null);
    assert.deepEqual(data.checks, sample.checks);
    assert.equal(JSON.parse(data.details).durationMs, 75);
    assert.match(data.profile, /^\/isolated\/profiles\/[0-9a-f]{64}$/);
    for (const field of ["token", "cookies", "credentials", "authorization", "api-key"]) {
      for (const value of [marker, '"' + marker + '"', "'" + marker + "'"]) {
        const log = filter("调试 " + field + "=" + value + "\n后续记录 1280×900");
        assert(!log.includes(marker), field);
        assert(log.includes("后续记录 1280×900"));
      }
    }
    assert(!filter("失败 " + JSON.stringify(sample)).includes(marker));
  }
});

function fakeChild(events, code = 0) {
  const text = events.map(([kind, data]) => eventPrefix + JSON.stringify({ kind, data })).join(
    "\n",
  );
  const stdout = new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode("合成日志\n" + text);
      controller.enqueue(bytes.slice(0, 5));
      controller.enqueue(bytes.slice(5));
      controller.close();
    },
  });
  return {
    status: Promise.resolve({ success: code === 0, code }),
    stdout,
    stderr: new Response("").body,
  };
}

Deno.test("容器超时仍保存完整的阶段证据，标记超时且不伪造主报告", async () => {
  await temporary(async (dir) => {
    const file = "verify-completed.json";
    const stage = {};
    const report = linuxReport();
    const events = [["evidence", { file, data: { status: "passed", durationMs: 12 } }]];
    await assert.rejects(
      readContainer(fakeChild(events, 124), dir, report, stage, () => {}),
      /退出码 124/,
    );
    assert.equal(stage.exitCode, 124);
    assert.equal(stage.timedOut, true);
    assert.equal(report.verification, undefined);
    assert.deepEqual(JSON.parse(await Deno.readTextFile(join(dir, file))), events[0][1].data);
    await assert.rejects(Deno.lstat(join(dir, "verify.json")), Deno.errors.NotFound);
  });
});

// 用真实结构的合成样本重放采集和传输，不读取用户目录或启动实际容器。
function writeRuntimeGroup(dir, plan, mutate = () => {}) {
  const { baselines, candidate } = createRuntimeSamples(plan);
  const { group } = candidate.performance.baselineComparison;
  const file = `${sampleFolder}/plan-${plan}-runtime.json`;
  const refs = [1, 2, 3].map((i) => `${sampleFolder}/baseline-${group}-${i}.json`);
  candidate.performance.baselineComparison.paths = refs.map((path) => join(dir, path));
  for (const sample of [...baselines, candidate]) {
    sample.profile = "/tmp/raw-id" + sample.profile;
    sample.extensionPath = "/tmp/raw-id/" + sample.extensionPath;
  }
  mutate(candidate, baselines);
  if (plan % 3 === 1) {
    baselines.forEach((item, i) => saveEvidence(dir, refs[i], item));
  }
  saveEvidence(dir, file, candidate);
  return {
    file,
    group,
    paths: candidate.performance.baselineComparison.paths,
    build: candidate.extensionPath,
  };
}

async function collected(dir) {
  const result = new Map();
  await collectEvidence(dir, (kind, { file, data }) => {
    assert.equal(kind, "evidence");
    result.set(file, data);
  });
  return result;
}

async function verificationBatch(dir, environment = env) {
  const report = verified();
  report.browser.version = environment.chrome;
  const version = environment.chrome.split(" ").at(-1);
  const builds = {};
  report.runtimeBaselineGroups = [];
  report.browser.executable = "/opt/raw-id/chrome";
  const plans = report.stages.filter((s) =>
    s.name.endsWith("运行时与冻结性能") || s.name === "运行时适配 E2E 与性能"
  );
  for (const [i, stage] of plans.entries()) {
    const { file, group, paths, build } = writeRuntimeGroup(dir, i + 1, (candidate, baselines) => {
      for (const sample of [...baselines, candidate]) {
        sample.browser = "Chrome/" + version;
        sample.checks = fixtureChecks("runtime_host").filter((_, index) =>
          !sample.baseline || (index !== 5 && index < 9)
        );
      }
    });
    builds[i + 1] = build;
    stage.runtimeReport = join(dir, file);
    stage.runtimeBaseline = { group, paths };
    if (i % 3 === 0) {
      report.runtimeBaselineGroups.push({ group, paths, status: "passed" });
      Object.assign(report.stages.find((s) => s.name.endsWith(`（${group}）`)), { group, paths });
    }
  }
  report.inputCanary = { extensionPath: "/tmp/raw-id/builds/./plan-2/" };
  report.findCompatPath = "/tmp/raw-id/builds/plan-2";
  saveEvidence(dir, "verify.json", report);
  const details = createVerifyDetails(version, builds, report.startedAt);
  for (const [file, detail] of Object.entries(details)) saveEvidence(dir, file, detail);
  return await collected(dir);
}

function eventsOf(batch, environment = env, refs = history) {
  const events = [["environment", environment], ["history", refs]];
  for (const [file, data] of batch) events.push(["evidence", { file, data }]);
  return events;
}

function linuxReport(environment = env) {
  return {
    mode: "verify",
    commit,
    linuxTarget: environment.linuxTarget,
    source: { files: 700, dirty: true },
    stages: [],
  };
}

Deno.test("Linux 逐轮匿名化并保留 18 份采样身份、复核顺序和全部性能数值", async () => {
  await temporary(async (dir) => {
    const batch = await verificationBatch(dir);
    assert.equal(batch.size, 56);
    assert(!JSON.stringify([...batch]).includes("raw-id"));
    assert(!JSON.stringify([...batch]).includes(dir));
    const traces = [...batch].filter(([file]) => file.startsWith(sampleFolder)).map(([, data]) =>
      data
    );
    assert.equal(new Set(traces.map((r) => r.profile)).size, 18);
    assert.equal(new Set(traces.map((r) => r.extensionPath)).size, 10);
    for (const { profile, extensionPath } of traces) {
      assert.match(profile, /^\/isolated\/profiles\/[a-f0-9]{64}$/);
      assert.match(extensionPath, /^\/isolated\/builds\/[a-f0-9]{64}$/);
      assert.equal(sanitize(profile), profile);
      assert.equal(sanitize(extensionPath), extensionPath);
    }
    const second = await collected(dir);
    assert.notEqual(second.get(runtime).profile, batch.get(runtime).profile);
    assert.notEqual(second.get(runtime).extensionPath, batch.get(runtime).extensionPath);

    const outer = linuxReport();
    const stage = { log: "linux.logs/verify.log" };
    const logs = join(dir, "linux.logs");
    assert.equal(
      await readContainer(fakeChild(eventsOf(batch)), logs, outer, stage, () => {}),
      "partial",
    );
    assert.equal(outer.stages.find((s) => s.runtimeReport).runtimeReport, "linux.logs/" + runtime);
    assert(outer.stages.every((item) => item.log === stage.log));
    assert(!outer.geometry);
    const read = (file) => JSON.parse(Deno.readTextFileSync(join(logs, file)));
    const inner = read("verify.json");
    const records = inner.stages.filter((s) => s.runtimeReport);
    assert.equal(records.length, 9);
    assert.equal(inner.inputCanary.extensionPath, read(records[1].runtimeReport).extensionPath);
    assert.equal(inner.findCompatPath, inner.inputCanary.extensionPath);
    for (const [i, record] of records.entries()) {
      const candidate = read(record.runtimeReport);
      const baselines = record.runtimeBaseline.paths.map(read);
      const expected = createRuntimeSamples(i + 1);
      expected.candidate.performance.baselineComparison.paths = record.runtimeBaseline.paths;
      assert.deepEqual(candidate.performance, expected.candidate.performance);
      assert.deepEqual(
        baselines.map((b) => b.performance),
        expected.baselines.map((b) => b.performance),
      );
      assert.equal(assertRuntimeEvidence(baselines, candidate, i + 1), true);
    }
  });
});

Deno.test("匿名化不能让重复身份、错版构建、伪造通过或错误引用变成有效样本", async () => {
  for (
    const mutate of [
      (c, b) => c.profile = b[0].profile + "/alias/..",
      (_, b) => b[1].profile = b[2].profile + "/",
      (c, b) => c.extensionPath = b[0].extensionPath,
      (_, b) => b[2].extensionPath += "-other",
      (c) => c.profile = "[本机路径]",
      (c) => c.performance.v8CompileMs.p95 += 1,
      (c) => c.performance.relativeComparisons[0].baselineValues[1] += 1,
      (c) => c.performance.baselineComparison.paths[0] = "/tmp/raw-id/baseline-1-3-1.json",
    ]
  ) {
    await temporary(async (dir) => {
      writeRuntimeGroup(dir, 1, mutate);
      saveEvidence(dir, "verify.json", { status: "passed" });
      const batch = await collected(dir);
      const baselines = [1, 2, 3].map((i) => batch.get(`${sampleFolder}/baseline-1-3-${i}.json`));
      assert.equal(batch.size, 5);
      assert(!JSON.stringify([...batch]).includes("raw-id"));
      assert.throws(() => assertRuntimeEvidence(baselines, batch.get(runtime), 1));
    });
  }
});

Deno.test("容器回收只选报告，去除敏感字段，单个报告截断不丢失其余失败证据", async () => {
  await temporary(async (dir) => {
    saveEvidence(dir, runtime, {
      status: "failed",
      profile: "private",
      userDataDir: "private",
      browserWsEndpoint: "private",
      browserPid: 1200,
      fixtureUrl: "private",
      framePaths: ["/fixture", "/child", "/cross"],
      executable: "/private",
      token: "private",
      accessToken: "private",
      refresh_token: "private",
      cookies: [{ value: "private" }],
      credentials: { user: "private" },
      authorization: "private",
      performance: { absoluteBudgetPassed: false },
    });
    saveEvidence(dir, "verify.json", { status: "failed", runtimeReport: join(dir, runtime) });
    await Deno.writeTextFile(join(dir, "verify-extra.json"), "{");
    await Deno.writeTextFile(join(dir, "ignored.json"), "private");
    const kept = {};
    await assert.rejects(
      collectEvidence(dir, (_, { file, data }) => kept[file] = data),
      /verify-extra\.json/,
    );
    assert.deepEqual(kept, {
      "verify.json": { status: "failed", runtimeReport: runtime },
      [runtime]: {
        status: "failed",
        framePaths: ["/fixture", "/child", "/cross"],
        executable: "[本机路径]",
        performance: { absoluteBudgetPassed: false },
      },
    });
  });
});

Deno.test("独立 Linux 入口拒绝伪造报告及缺少行为检查的样本并保留已收证据", async () => {
  await temporary(async (dir) => {
    const valid = await verificationBatch(dir);
    const detail = "verify-pages-hints.json";
    for (
      const [name, change, pattern] of [
        ["单份失败", (c) => c.status = "failed", /运行时证据/],
        ["绝对预算失败", (c) => c.performance.absoluteBudgetPassed = false, /绝对预算/],
        ["空样本", (_, b) => b.set(runtime, {}), /UTC 时间/],
        ["错误浏览器", (c) => c.browser = "Chrome/153.0.8010.52", /运行时证据/],
        ["错误分组", (c) => c.performance.baselineComparison.group = "7-9", /性能复算/],
        ["缺原始值", (c) => delete c.performance.initializationObservedMs.rawSamples, /性能复算/],
        ["缺行为", (c) => delete c.checks, /运行时行为/],
        ["漏行为", (c) => c.checks.pop(), /运行时行为/],
        ["稳定内存超限", (c) => c.performance.memory.stableHeapBytes.p95 *= 2, /性能复算/],
        ["缺冻结标签", (_, _b, refs) => delete refs["v0.1.16"], /Git 历史/],
        ["内层非零", (_, b) => b.get("verify.json").stages[0].exitCode = 1, /退出码/],
        ["引用错位", (_, b) => {
          const stages = b.get("verify.json").stages;
          const record = stages.find((s) => s.runtimeReport);
          stages[0].runtimeReport = record.runtimeReport;
          stages[0].runtimeBaseline = record.runtimeBaseline;
          delete record.runtimeReport;
          delete record.runtimeBaseline;
        }, /候选顺序/],
        ["缺专项", (_, b) => b.delete(detail), Deno.errors.NotFound],
        ["专项失败", (_, b) => b.get(detail).checks[0].status = "failed", /专项报告/],
      ]
    ) {
      const batch = structuredClone(valid);
      const refs = { ...history };
      change(batch.get(runtime), batch, refs);
      const logs = join(dir, name);
      const events = eventsOf(batch, env, refs);
      await assert.rejects(
        readContainer(fakeChild(events), logs, linuxReport(), {}, () => {}),
        pattern,
        name,
      );
      assert.deepEqual(
        JSON.parse(await Deno.readTextFile(join(logs, runtime))),
        batch.get(runtime),
      );
    }
  });
});

Deno.test("两种目标不得混用，重试、漏收、非零退出和探针失败均保留证据", async () => {
  await temporary(async (dir) => {
    const batch = await verificationBatch(dir);
    const log = () => {};
    const run = (name, events, report = linuxReport(), code = 0) =>
      readContainer(fakeChild(events, code), join(dir, name + ".logs"), report, {}, log);
    await assert.rejects(
      run("mixed", eventsOf(batch, arm), linuxReport(arm)),
      /正式验证浏览器版本/,
    );
    const nativeBatch = await verificationBatch(join(dir, "native"), arm);
    const native = linuxReport(arm);
    assert.equal(await run("native", eventsOf(nativeBatch, arm), native), "partial");
    assert.equal(native.browser.version, arm.chrome);
    assert.equal(native.summary.counts.skipped, 14);
    const mismatch = linuxReport();
    mismatch.source.dirty = false;
    await assert.rejects(run("dirty", eventsOf(batch), mismatch), /工作区/);
    const retried = structuredClone(batch);
    retried.get("verify.json").stages[0].retries = 1;
    await assert.rejects(run("retry", eventsOf(retried)), /重试/);
    const saved = JSON.parse(await Deno.readTextFile(join(dir, "retry.logs/verify.json")));
    assert.equal(saved.stages[0].retries, 1);
    const incomplete = new Map(batch);
    incomplete.delete(runtime);
    await assert.rejects(run("incomplete", eventsOf(incomplete)), /完整回收/);
    const failed = linuxReport();
    await assert.rejects(run("failed", eventsOf(batch), failed, 1), /退出码/);
    assert.equal(failed.verification, "failed.logs/verify.json");
    const events = eventsOf([]);
    await assert.rejects(run("missing", events), /正式验证报告/);
    const bad = { mode: "probe", commit, stages: [] };
    events.push(["geometry", { box: { ...box, outerHeight: 600 } }]);
    await assert.rejects(run("bad", events, bad), /容纳/);
    assert.equal(bad.geometry.box.outerHeight, 600);
  });
});
