#!/usr/bin/env -S deno run --frozen -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 仓库根目录运行，显式设置 PUPPETEER_EXECUTABLE_PATH 指向 Chrome for Testing。
// deno run --frozen -A scripts/ci/ci_stability.js --report <本机全新绝对路径.json>
import * as path from "@std/path";
import { buildArtifacts, commandOutput } from "../release/release_artifacts.js";
import { hintsChecks, selectionEvidence } from "./ci_preflight.js";
import { buildInputCanary } from "../../tests/e2e/helpers/build_runtime_canary.js";

const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../..");
const rounds = 3;
class StabilityError extends Error {}
const suites = [
  ["智能划词 E2E", "smart_selection", 14, /^无头专项完成；/m],
  [
    "智能划词授权与生命周期 E2E",
    "smart_selection_lifecycle",
    5,
    /^智能划词生命周期专项通过：Chrome\/[\d.]+；/m,
  ],
  [
    "智能划词与全文搜索交接 E2E",
    "smart_selection_handoff",
    13,
    /^S10\/F11 划词与全文搜索交接专项通过。$/m,
  ],
  ["跨标签正文搜索 E2E", "tab_full_text_search", 19, /^跨标签正文搜索主专项通过；/m],
  [
    "跨标签正文搜索生命周期 E2E",
    "tab_full_text_lifecycle",
    20,
    /^全文搜索生命周期专项通过 (\d+) 组$/m,
  ],
  ["方案 9 完整提示依赖组", "hints_canary"],
];

export function reportPath(args) {
  if (
    args.length !== 2 || args[0] !== "--report" || !path.isAbsolute(args[1]) ||
    !/^.+\.json$/.test(path.basename(args[1]))
  ) {
    throw new StabilityError("只接受 --report <本机全新绝对路径.json>，固定执行三轮。");
  }
  return path.normalize(args[1]);
}

// 只保留源码中登记的检查名、数值和栈位置。原始错误、选区、调试地址和机器路径均不转存。
function diagnostics(text) {
  const locations = [
    ...new Set(Array.from(
      text.matchAll(/(?:^|[/\\])((?:scripts|tests)[/\\][\w/\\-]+\.js:\d+:\d+)\b/gm),
      (m) => m[1],
    )),
  ].slice(0, 12);
  const dimensions = Array.from(
    text.matchAll(/"(outerWidth|outerHeight|innerWidth|innerHeight)":\s*(\d+)/g),
    ([, name, value]) => [name, Number(value)],
  ).slice(0, 8);
  return {
    locations,
    dimensions,
    cacheMiss: /not found in cache|--cached-only/i.test(text),
    permissionDenied: /NotCapable|PermissionDenied/.test(text),
    timeout: /TimeoutError|超时/.test(text),
    disconnected: /onClientDisconnect|Navigating frame was detached|(?:Target|Session) closed/.test(
      text,
    ),
  };
}

// #80 的窗口断言先于首个业务用例。只取尺寸与相对时序，保留调整前后两次实测。
function viewportTrace(text, id) {
  const matches = [...text.matchAll(/划词无头窗口尺寸(?:已复核|检查失败) (\{[^\n]*\})/g)];
  if (!matches.length) return null;
  try {
    const trace = selectionEvidence(JSON.parse(matches[0][1]), id);
    if (matches.length !== 1 || !matches[0][0].startsWith("划词无头窗口尺寸已复核 ")) {
      trace.passed = false;
    }
    return trace;
  } catch {
    return null;
  }
}

function standardChecks(result, minimum, finish, id) {
  const { stdout, stderr, source } = result;
  const expected = new Set(
    Array.from(source.matchAll(/await stage\(\s*"([^"\n]+)"/g), (m) => m[1]),
  );
  const checks = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = id === "tab_full_text_lifecycle"
      ? /^通过：(.+)$/.exec(line)
      : /^通过 (.+)，耗时 (\d+) 毫秒$/.exec(line);
    if (match && expected.has(match[1]) && (!match[2] || Number.isSafeInteger(Number(match[2])))) {
      checks.push({ name: match[1], ...(match[2] && { durationMs: Number(match[2]) }) });
    }
  }
  const failed = Array.from(stderr.matchAll(/^失败[ ：](.+)$/gm), (m) => m[1])
    .filter((name) => expected.has(name));
  const terminal = finish.exec(stdout);
  const viewport = id === "smart_selection" || id === "smart_selection_lifecycle"
    ? viewportTrace(stdout + "\n" + stderr, id)
    : undefined;
  const completed = !!terminal && (viewport === undefined || viewport?.passed === true) &&
    (terminal[1] === undefined || Number(terminal[1]) === checks.length);
  const unique = new Set(checks.map((check) => check.name)).size;
  return {
    valid: completed && !failed.length && expected.size >= minimum && unique === expected.size &&
      checks.length === unique,
    evidence: { completed, expected: expected.size, passed: unique, failed, viewport },
    checks,
  };
}

// 业务失败仍跑完三轮。只有本次进程退出未确认，才封住后续启动并逐项记录未运行。
export async function runStability({ commit, logDir, prepare, invoke, cleanup, writeLog }) {
  const report = { commit, startedAt: new Date().toISOString(), rounds, stages: [] };
  let blockedBy;
  async function stage(fields, action) {
    const start = performance.now();
    const number = String(report.stages.length + 1).padStart(2, "0");
    const record = {
      ...fields,
      log: `${logDir}/${number}.log`,
      status: "failed",
      startedAt: new Date().toISOString(),
    };
    const detail = {};
    try {
      if (await action(record, detail)) record.status = "passed";
    } catch (error) {
      detail.diagnostics = diagnostics(String(error?.stack ?? error));
      record.error ??= error instanceof StabilityError ? error.message : "阶段执行异常";
    }
    record.finishedAt = new Date().toISOString();
    record.durationMs = Math.round(performance.now() - start);
    try {
      await writeLog(record.log, { ...record, ...detail });
    } catch {
      if (record.status !== "skipped") record.status = "failed";
      record.error = (record.error ? record.error + "，" : "") + "阶段日志写入失败";
    }
    report.stages.push(record);
  }
  let builds;
  await stage({ name: "独立无头浏览器与隔离构建" }, async (record, detail) => {
    builds = await prepare();
    record.evidence = {
      browser: builds.version,
      sha256: builds.sha256,
      dirty: builds.dirty,
      defaultPlan: 1,
    };
    if (!builds.visual || !builds.pages) {
      detail.buildFailure = builds.buildFailure;
      throw new StabilityError("方案 4 或方案 9 隔离构建失败");
    }
    Object.assign(record.evidence, { frozenPlan: 4, candidatePlan: 9 });
    return true;
  });
  if (builds) {
    for (let round = 1; round <= rounds; round++) {
      for (const [label, id, minimum, finish] of suites) {
        const script = `tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`;
        const name = `第 ${round} 轮 · ${label}`;
        await stage(
          { name, script, round, exitCode: null, evidence: { passed: 0 } },
          async (record, detail) => {
            if (blockedBy) {
              record.status = "skipped";
              record.reason = `未运行，${blockedBy} 的自有进程清理未确认`;
              record.evidence.launches = 0;
              return false;
            }
            const hints = id === "hints_canary";
            if (hints && (!builds.visual || !builds.pages)) {
              throw new StabilityError("提示对照未就绪，禁止以默认构建替代");
            }
            const result = await invoke({ script, round, hints }, builds);
            record.exitCode = result.code;
            record.timedOut = result.timedOut;
            // 先保存清理状态，避免业务证据解析异常或写日志失败后又启动下一项。
            Object.assign(record.evidence, {
              launches: result.launches,
              forced: result.forced,
              cleanupFailed: !!result.cleanupFailed,
            });
            if (result.cleanupFailed) {
              blockedBy = name;
              record.error = "本次自有进程清理核对失败";
            }
            if (result.outputFailed) record.evidence.outputFailed = true;
            const { valid, evidence, checks } = finish
              ? standardChecks(result, minimum, finish, id)
              : hintsChecks(result, builds.version, { 4: builds.visual, 9: builds.pages }, 9);
            Object.assign(record.evidence, evidence);
            detail.checks = checks;
            detail.diagnostics = diagnostics(result.stdout + "\n" + result.stderr);
            if (hints && !valid) {
              // 超时可能来不及写提示报告，保留两组已完成的进度，不据此补判通过。
              detail.progress = [4, 9].map((plan) => ({
                plan,
                completed: result.stdout.split("\n").filter((line) =>
                  line.includes(`Hints（方案${plan}）：`) && line.endsWith(" 通过")
                ).length,
              }));
            }
            // 交接专项另建无痕对照，提示专项各建一个旧版和新版浏览器。
            const expectedLaunches = hints || id === "smart_selection_handoff" ? 2 : 1;
            if (result.cleanupFailed) return false;
            if (result.timedOut) record.error = "专项超过 600 秒";
            else if (result.outputFailed) record.error = "专项输出采集未完成";
            else if (result.forced) record.error = "专项未自行关闭本次浏览器";
            else if (result.launches !== expectedLaunches) record.error = "实际浏览器启动次数不符";
            else if (!valid) record.error = "专项验证证据不完整或不一致";
            return result.code === 0 && !record.error;
          },
        );
      }
    }
  }
  await stage({ name: "清理本次隔离资源" }, async () => {
    await cleanup({ cleanupFailed: !!blockedBy });
    if (blockedBy) throw new StabilityError("未确认本次进程退出，保留仍可能在使用的隔离目录");
    return true;
  });
  report.finishedAt = new Date().toISOString();
  report.status = report.stages.every((stage) => stage.status === "passed") &&
      report.stages.length === 2 + rounds * suites.length
    ? "passed"
    : "failed";
  return { report, exitCode: report.status === "passed" ? 0 : 1 };
}

// 六个专项均自行创建 profile。再在实际启动处限制无头参数、临时目录和回环访问，
// 让直接调用 Puppeteer 的提示专项与全文搜索具有相同的网络边界。
const launcher = `#!/bin/sh
set -eu
headless=false
profile=
for arg do
  case "$arg" in
    --headless|--headless=new) headless=true ;;
    --user-data-dir=*) profile=\${arg#*=} ;;
  esac
done
[ "$headless" = true ] || exit 2
case "$profile" in "$TMPDIR"/browser-toolbox-*) ;; *) exit 2 ;; esac
printf '%s\\n' "$$" >> "$TMPDIR/launches"
exec "$STABILITY_CFT" --disable-background-networking \\
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1' \\
  --proxy-server=http://127.0.0.1:9 '--proxy-bypass-list=localhost;127.0.0.1' "$@"
`;

export function childOptions(job, builds, directory, inherited) {
  const env = {};
  for (const key of ["PATH", "HOME", "DENO_DIR", "XDG_CACHE_HOME", "LANG", "LC_ALL", "TZ"]) {
    if (inherited[key]) env[key] = inherited[key];
  }
  return {
    cwd: root,
    args: [
      "run",
      "--frozen",
      "--cached-only",
      "--no-prompt",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-sys",
      "--allow-run",
      "--allow-net=127.0.0.1,localhost,[::1]",
      job.script,
    ],
    clearEnv: true,
    env: {
      ...env,
      TMPDIR: directory,
      TMP: directory,
      TEMP: directory,
      NO_COLOR: "1",
      STABILITY_CFT: builds.executable,
      PUPPETEER_EXECUTABLE_PATH: builds.launcher,
      BROWSER_TOOLBOX_ALLOW_HEADED_TESTS: "false",
      BROWSER_TOOLBOX_E2E_HEADLESS: "true",
      BROWSER_TOOLBOX_E2E_BROWSER_URL: "",
      BROWSER_TOOLBOX_E2E_EXTENSION_ID: "",
      BROWSER_TOOLBOX_E2E_EXTENSION_PATH: job.hints ? builds.pages : builds.base,
      ...(job.hints && {
        BROWSER_TOOLBOX_HINTS_PLAN_VERSION: "9",
        BROWSER_TOOLBOX_HINTS_COMPAT_PATH: builds.visual,
        BROWSER_TOOLBOX_HINTS_KEEP_OPEN: "false",
        BROWSER_TOOLBOX_HINTS_REPORT: path.join(directory, "hints.json"),
      }),
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  };
}

const cleanupWaitMs = 1000;
const browserIO = {
  readTextFile: Deno.readTextFile,
  inspect: (pid) =>
    new Deno.Command("ps", {
      args: ["-ww", "-p", pid, "-o", "command="],
      signal: AbortSignal.timeout(cleanupWaitMs),
    }).output(),
  kill: Deno.kill,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// 每次发信号前重新核对登记 PID 和本阶段独占的 profile。PID 已被其他进程复用时不干预。
export async function collectBrowsers(directory, io = browserIO) {
  const lines = await io.readTextFile(path.join(directory, "launches"));
  const prefix = `--user-data-dir=${directory}/browser-toolbox-`;
  let launches = 0, forced = false, cleanupFailed = false;
  for (const pid of lines.split("\n").filter(Boolean)) {
    if (!/^[1-9]\d*$/.test(pid) || Number(pid) <= 1 || Number(pid) > 2147483647) {
      cleanupFailed = true;
      continue;
    }
    launches++;
    try {
      for (const signal of ["SIGTERM", "SIGKILL", null]) {
        const result = await io.inspect(pid);
        const command = new TextDecoder().decode(result.stdout).trim();
        if (result.code === 1 && !command && !result.stderr.length) break;
        if (!result.success || !command) throw new Error("无法核实隔离浏览器是否已关闭");
        const owned = command.split(/\s+/).some((arg) =>
          arg.startsWith(prefix) && !arg.slice(prefix.length).includes("/")
        );
        if (!owned) break;
        if (!signal) throw new Error("隔离浏览器清理失败");
        try {
          io.kill(Number(pid), signal);
          forced = true;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        await io.wait(cleanupWaitMs);
      }
    } catch {
      // 一项无法确认也要继续核实同阶段的其他登记，不能遗留第二个浏览器。
      cleanupFailed = true;
    }
  }
  return { launches, forced, cleanupFailed };
}

async function waitAtMost(task, ms) {
  let timer;
  try {
    return await Promise.race([task, new Promise((resolve) => timer = setTimeout(resolve, ms))]);
  } finally {
    clearTimeout(timer);
  }
}

// 后代可能持有输出管道。并行读取两条流，以直接子进程的退出为准启动清理，不等管道关闭。
export async function finishChild(child, collect, wait = waitAtMost) {
  const output = { stdout: "", stderr: "", outputFailed: false };
  const readers = [];
  async function drain(key) {
    const decoder = new TextDecoder();
    try {
      const reader = child[key].getReader();
      readers.push(reader);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        output[key] += decoder.decode(value, { stream: true });
      }
      output[key] += decoder.decode();
    } catch {
      output.outputFailed = true;
    }
  }
  const streams = Promise.all([drain("stdout"), drain("stderr")]);
  const status = child.status.catch(() => null);
  let exit = await wait(status, 600000);
  const timedOut = exit === undefined;
  if (timedOut) {
    try {
      child.kill("SIGKILL");
    } catch { /* 退出竞态仍用原进程句柄确认。 */ }
    exit = await wait(status, cleanupWaitMs);
  }
  if (!exit) {
    try {
      child.unref();
    } catch { /* 句柄失效仍需核实登记的浏览器。 */ }
  }
  let browsers;
  try {
    browsers = await collect();
  } catch {
    browsers = { cleanupFailed: true };
  }
  if (!await wait(streams, cleanupWaitMs)) {
    output.outputFailed = true;
    for (const reader of readers) reader.cancel().catch(() => {});
  }
  return {
    ...output,
    ...browsers,
    code: exit?.code ?? null,
    timedOut,
    cleanupFailed: !exit || !!browsers.cleanupFailed,
  };
}

async function invoke(job, builds, directory) {
  const options = childOptions(job, builds, directory, Deno.env.toObject());
  const source = await Deno.readTextFile(path.join(root, job.script));
  await Deno.writeTextFile(path.join(directory, "launches"), "", { createNew: true });
  const child = new Deno.Command(Deno.execPath(), options).spawn();
  const output = await finishChild(child, () => collectBrowsers(directory));
  let hints;
  if (job.hints) {
    // 提示原报告含有临时会话地址，只在隔离区内读取，持久证据由 hintsChecks 逐字段选取。
    try {
      hints = JSON.parse(await Deno.readTextFile(options.env.BROWSER_TOOLBOX_HINTS_REPORT));
    } catch { /* 缺失或损坏的报告由证据校验判失败，保留真实退出码。 */ }
  }
  return { ...output, source, hints };
}

async function prepareBuilds(temporary, commit) {
  const supplied = Deno.env.get("PUPPETEER_EXECUTABLE_PATH");
  if (!supplied || !path.isAbsolute(supplied)) throw new StabilityError("须提供 CFT 绝对路径");
  const executable = await Deno.realPath(supplied);
  if (Deno.build.os === "darwin" && path.basename(executable) !== "Google Chrome for Testing") {
    throw new StabilityError("须使用 Google Chrome for Testing 可执行文件");
  }
  const version = /^Google Chrome for Testing (\d+\.\d+\.\d+\.\d+)$/.exec(
    (await commandOutput(executable, ["--version"])).trim(),
  )?.[1];
  if (!version) throw new StabilityError("须使用 Chrome for Testing");
  const entry = path.join(temporary, "cft");
  await Deno.writeTextFile(entry, launcher, { createNew: true, mode: 0o700 });
  const output = path.join(temporary, "default");
  const artifacts = await buildArtifacts({ root, output });
  const sha256 = artifacts.artifacts.find((item) => item.kind === "chrome-store")?.sha256;
  if (artifacts.commit !== commit || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new StabilityError("默认构建与本次提交不一致");
  }
  // 对齐 verify.js 的 -pages-hints，旧提示来自方案 4，候选为方案 9。二者都从本次商店包生成。
  const base = path.join(output, "browser-toolbox");
  const builds = {
    executable,
    version,
    launcher: entry,
    base,
    sha256,
    dirty: artifacts.workingTreeDirty,
  };
  try {
    const visual = await buildInputCanary(root, base, { visual: true });
    const pages = await buildInputCanary(root, base, { pages: true });
    if (
      visual.planVersion === 4 && pages.planVersion === 9 &&
      visual.extensionPath !== pages.extensionPath
    ) {
      Object.assign(builds, { visual: visual.extensionPath, pages: pages.extensionPath });
    }
  } catch (error) {
    // 对照失败仍执行另外五项，三次提示检查均须记为失败。
    builds.buildFailure = diagnostics(String(error.stack ?? error));
  }
  return builds;
}

// 先独占本批日志目录，所有落盘仍用 createNew，拦截同名文件及并发写入。
export async function reserveReport(file, io = Deno) {
  const directory = path.dirname(file);
  const logDir = path.basename(file, ".json") + ".logs";
  await io.mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await io.lstat(file);
    throw new StabilityError("报告已存在，拒绝覆盖");
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await io.mkdir(path.join(directory, logDir), { mode: 0o700 });
  const write = (destination, data) =>
    io.writeTextFile(destination, JSON.stringify(data, null, 2) + "\n", {
      createNew: true,
      mode: 0o600,
    });
  return {
    logDir,
    writeLog: (log, data) => write(path.join(directory, log), data),
    finish: (data) => write(file, data),
  };
}

// 只登记本进程创建、已确认不再使用的专项目录。退出不明时保留共享构建和涉及的目录。
export function isolateSuites(prepare, run, io = Deno) {
  let temporary;
  const released = [];
  return {
    async prepare() {
      temporary = await io.makeTempDir({ dir: "/tmp", prefix: "bt-stability-" });
      return await prepare(temporary);
    },
    async invoke(job, builds) {
      const directory = await io.makeTempDir({ dir: temporary, prefix: "test-" });
      const result = await run(job, builds, directory);
      if (!result.cleanupFailed) released.push(directory);
      return result;
    },
    async cleanup({ cleanupFailed }) {
      if (!temporary) return;
      let failed = false;
      for (const directory of cleanupFailed ? released : [temporary]) {
        try {
          await io.remove(directory, { recursive: true });
        } catch {
          failed = true;
        }
      }
      if (failed) throw new StabilityError("未能清理全部已释放的隔离目录");
    },
  };
}

async function main() {
  const file = reportPath(Deno.args);
  if (Deno.cwd() !== root) throw new StabilityError("须从仓库根目录运行");
  const output = await reserveReport(file);
  Deno.env.set("GIT_OPTIONAL_LOCKS", "0");
  Deno.env.set("GIT_NO_LAZY_FETCH", "1");
  const commit = (await commandOutput("git", ["rev-parse", "HEAD"])).trim();
  const { report, exitCode } = await runStability({
    commit,
    logDir: output.logDir,
    ...isolateSuites(async (temporary) => {
      // 让构建器内部创建的所有临时目录也落入本进程独占的短路径下。
      Deno.env.set("TMPDIR", temporary);
      return await prepareBuilds(temporary, commit);
    }, invoke),
    async writeLog(log, data) {
      await output.writeLog(log, data);
      console.log(`${data.name} ${data.status} (${data.durationMs} ms)`);
    },
  });
  await output.finish(report);
  Deno.exitCode = exitCode;
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(
      error instanceof StabilityError
        ? error.message
        : "稳定性检查无法完成，请检查仓库根目录、全新绝对报告路径、日志目录与本机权限。",
    );
    Deno.exitCode = 1;
  }
}
