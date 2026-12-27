#!/usr/bin/env -S deno run --frozen -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 从仓库根目录运行，报告和同名 .logs 目录必须都不存在。
// deno run --frozen -A scripts/ci_linux.js --report "$PWD/local-development/tracking/preflight/linux/run-01.json"
// 加 --probe-only 仅检查环境并重放划词窗口首次断言。正式预检固定运行 scripts/verify.js。
// 默认 ci-amd64-152。仅 BROWSER_TOOLBOX_CI_LINUX_TARGET=native-arm64-153 启用独立
// ARM64 原生对照，两者须用不同的报告路径，无自动回退。镜像需含 runner、预热缓存、CFT、
// xvfb-run、xauth、xdpyinfo、git、tar、zip 和 unzip。运行时仅容器内回环网络可用。
// stages[].log 相对报告所在目录。仅原有 14 项有头跳过可为 partial，失败退出非零。
import * as path from "@std/path";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { commandOutput, isSourceFile } from "./release_artifacts.js";
import { publicVerification } from "./ci_verification_report.js";
import {
  checkVerify,
  headed,
  privateField,
  redactLogIds,
  redactPrivateFields,
  requiredChecks,
} from "./ci_preflight.js";
import { checkEnvironment, checkGeometry, eventPrefix, targetFor } from "./ci_linux/runner.js";
import { browserDigest as policyHash } from "./ci_linux/prepare_seccomp.js";

const root = path.dirname(path.dirname(path.fromFileUrl(import.meta.url)));
const preflightBase = "local-development/tracking/preflight";
const policyRelative = preflightBase + "/linux/policy/moby-browser.json";
const policyPath = path.join(root, policyRelative);
const now = () => new Date().toISOString();
const git = async (...args) =>
  await commandOutput("git", ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
    cwd: root,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
  });

export function parseArgs(args) {
  let file;
  let mode = "verify";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--probe-only" && mode === "verify") mode = "probe";
    else if (args[i] === "--report" && file === undefined) file = args[++i];
    else throw new Error("只接受 --report <绝对路径.json> 和可选 --probe-only");
  }
  if (
    !file || !path.isAbsolute(file) || /[\r\n\0]/.test(file) ||
    !/^.+\.json$/.test(path.basename(file))
  ) {
    throw new Error("--report 需要本机绝对路径和 .json 文件名");
  }
  return { file: path.normalize(file), mode };
}

export function sanitize(text) {
  return redactPrivateFields(stripVTControlCharacters(text))
    .replace(/file:\/\/\/tmp\/ci-linux\.[\w-]+\/(scripts|tests)\//g, "$1/")
    .replace(/(?:https?|wss?|chrome-extension|file|devtools):\/\/[^\s"'<>]+/gi, "[地址]")
    .replace(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+/gi, "[本机地址]")
    .replace(
      /(?:\/private)?\/(?:Users|home|root|var\/folders|tmp|run\/user)\/[^\s"'<>]*/g,
      "[本机路径]",
    )
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]+/g, "[已隐藏]");
}

function clean(value) {
  return JSON.parse(
    JSON.stringify(value, (key, item) => {
      if (privateField.test(key)) return undefined;
      return typeof item === "string" ? sanitize(item) : item;
    }),
  );
}

export function validatePolicy(file, digest) {
  if (file !== policyPath || digest !== policyHash) {
    throw new Error(`seccomp 策略必须位于 ${policyRelative} 且 SHA-256 与核准值一致`);
  }
}

async function copyPolicy(temporary) {
  const file = Deno.env.get("BROWSER_TOOLBOX_CI_SECCOMP_PROFILE");
  if (file === undefined) return;
  if (
    file !== policyPath || await Deno.realPath(file) !== file || !(await Deno.lstat(file)).isFile
  ) {
    throw new Error(`seccomp 策略必须是 ${policyRelative} 处的普通文件`);
  }
  const bytes = await Deno.readFile(file);
  validatePolicy(file, createHash("sha256").update(bytes).digest("hex"));
  // 仅向 Docker 交付已经核对过的字节，避免校验后源文件被替换。
  const copy = path.join(temporary, "seccomp.json");
  await Deno.writeFile(copy, bytes, { createNew: true, mode: 0o600 });
  return copy;
}

export function sourceCandidate(file) {
  // 与源码包共用同一份输入规则。已知的本机产物排除，未知配置及可疑数据直接拒绝。
  return Boolean(file) && isSourceFile(file);
}

export async function copySources(source, destination, files) {
  const hash = createHash("sha256");
  let count = 0;
  source = await Deno.realPath(source);
  for (const file of [...new Set(files)].filter(sourceCandidate).sort()) {
    const input = path.join(source, file);
    let stat;
    try {
      stat = await Deno.lstat(input);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue; // 已跟踪但本轮删除。
      throw error;
    }
    if (!stat.isFile || await Deno.realPath(input) !== input) {
      throw new Error("快照禁止符号链接、子模块或特殊文件");
    }
    const target = path.join(destination, file);
    const bytes = await Deno.readFile(input);
    const mode = stat.mode & 0o111 ? 0o755 : 0o644;
    await Deno.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await Deno.writeFile(target, bytes, { mode, createNew: true });
    await Deno.chmod(target, mode);
    hash.update(JSON.stringify([file, mode, bytes.length])).update(bytes);
    count++;
  }
  return { files: count, sha256: hash.digest("hex") };
}

async function snapshot(input, commit) {
  if ((await git("rev-parse", "--is-shallow-repository")).trim() !== "false") {
    throw new Error("冻结对照要求完整 Git 历史");
  }
  await Deno.mkdir(input);
  await Deno.chmod(input, 0o755);
  const bundle = path.join(input, "history.bundle");
  await git("bundle", "create", bundle, "HEAD", "refs/tags/v0.1.16");
  await Deno.chmod(bundle, 0o644);
  const files = await git("ls-files", "--cached", "--others", "--exclude-standard", "-z");
  const source = await copySources(root, path.join(input, "tree"), files.split("\0"));
  source.dirty = (await git("status", "--porcelain=v1", "--untracked-files=all", "-z")).length > 0;
  if ((await git("rev-parse", "HEAD")).trim() !== commit) throw new Error("复制期间 HEAD 发生变化");
  return source;
}

export function dockerArgs({ input, imageId, commit, mode, policy, linuxTarget, translated }) {
  const target = targetFor(linuxTarget);
  if (/[\r\n,"]/.test(input)) throw new Error("快照路径含不支持的挂载字符");
  return [
    "run",
    "--rm",
    "--init",
    "--pull=never",
    "--platform=" + target.platform,
    "--user=runner",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges",
    ...(policy ? ["--security-opt", "seccomp=" + policy] : []),
    "--mount",
    `type=bind,source=${input},target=/snapshot,readonly`,
    "--env",
    "BROWSER_TOOLBOX_CI_LINUX_TARGET=" + target.name,
    ...(target.name === "ci-amd64-152" && translated === true
      ? ["--env", "BROWSER_TOOLBOX_CI_TRANSLATED_AMD64=true"]
      : []),
    "--env",
    "BROWSER_TOOLBOX_E2E_HEADLESS=true",
    "--env",
    "BROWSER_TOOLBOX_E2E_BROWSER_URL=",
    "--env",
    "BROWSER_TOOLBOX_ALLOW_HEADED_TESTS=false",
    "--env",
    "BROWSER_TOOLBOX_E2E_EXTENSION_ID=",
    "--env",
    "DENO_NO_UPDATE_CHECK=1",
    "--env",
    "DENO_FROZEN=1",
    "--env",
    "NO_COLOR=1",
    "--env",
    "CI=true",
    "--entrypoint",
    "/bin/sh",
    imageId,
    "-euc",
    'cd "$(mktemp -d /tmp/ci-linux.XXXXXXXX)"\n' +
    "cp -R /snapshot/tree/. .\n" +
    // 超时会终止整个 Xvfb 进程组。验证结束后只读采集本次私有目录，不重启浏览器。
    "reports=$(mktemp -d /tmp/ci-reports.XXXXXXXX)\nrunCode=0\ncollectCode=0\n" +
    'timeout -k 5s 40m xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24" ' +
    'deno run --frozen --cached-only -A scripts/ci_linux/runner.js "$@" "$reports" || runCode=$?\n' +
    'if [ "$3" = verify ]; then\n' +
    "  timeout -k 5s 60s deno run --frozen --cached-only --no-prompt --allow-read --allow-env --allow-sys=uid " +
    'scripts/ci_linux/runner.js "$@" "$reports" --collect || collectCode=$?\n' +
    'fi\nprintf "\\n验证退出码 %s，采集退出码 %s\\n" "$runCode" "$collectCode"\n' +
    'if [ "$runCode" -ne 0 ]; then exit "$runCode"; fi\nexit "$collectCode"',
    "ci-linux",
    target.name,
    commit,
    mode,
  ];
}

export function localEndpoint(endpoint) {
  if (!/^unix:\/\/\/[^\r\n]+$/.test(endpoint)) throw new Error("只允许本机 Docker Unix 套接字");
  return endpoint;
}

export function checkPlatform(linuxTarget, actual) {
  const target = targetFor(linuxTarget);
  const { host, hostKernelArch, engine, image, imageId, platform } = actual;
  if (
    !/^sha256:[a-f0-9]{64}$/.test(imageId) || platform !== target.platform || image !== target.image
  ) {
    throw new Error("本机镜像、摘要或目标架构不符");
  }
  if (target.name === "native-arm64-153") {
    const nativeHost = host === "darwin/aarch64" && hostKernelArch === "arm64" ||
      host === "linux/aarch64" && hostKernelArch === "aarch64";
    if (!nativeHost || engine !== "linux/arm64") {
      throw new Error("ARM64 原生对照要求宿主 Deno、uname 和 Docker 引擎均为 ARM64");
    }
  }
  return !host.endsWith("/" + target.arch) || engine !== target.platform;
}

async function dockerClient(temporary, report) {
  const { image, name } = targetFor(Deno.env.get("BROWSER_TOOLBOX_CI_LINUX_TARGET"));
  report.linuxTarget = name;
  const policy = await copyPolicy(temporary);
  const envHost = !Deno.env.get("DOCKER_CONTEXT") && Deno.env.get("DOCKER_HOST");
  const endpoint = localEndpoint(
    envHost || (await commandOutput("docker", [
      "context",
      "inspect",
      "--format",
      "{{.Endpoints.docker.Host}}",
    ])).trim(),
  );
  // 不让 CLI 自动注入日常 Docker 配置中的代理地址和凭据。
  const options = { clearEnv: true, env: { PATH: Deno.env.get("PATH"), HOME: temporary } };
  const prefix = ["--config", temporary, "--host", endpoint];
  const docker = async (...args) =>
    (await commandOutput("docker", [...prefix, ...args], options)).trim();
  const [imageId, platform] = (await docker(
    "image",
    "inspect",
    "--format",
    "{{.Id}} {{.Os}}/{{.Architecture}}",
    image,
  )).split(" ");
  const engine = await docker("version", "--format", "{{.Server.Os}}/{{.Server.Arch}}");
  report.platform = {
    host: Deno.build.os + "/" + Deno.build.arch,
    hostKernelArch: (await commandOutput("uname", ["-m"])).trim(),
    engine,
    image,
    imageId,
    platform,
    seccomp: policy ? policyHash : "docker-default",
    note: name === "native-arm64-153"
      ? "ARM64 原生对照使用独立的 CFT 153，不能替代 amd64 的 CFT 152 或远端 CI 结果。"
      : "本地容器及兼容层的性能只用于预检，不能替代原生或远端 CI 实测。",
  };
  report.platform.translated = checkPlatform(name, report.platform);
  return { options, prefix, imageId, policy };
}

// 兼容只查看阶段摘要的调用方。正式判定由 readContainer 对落盘证据调用 checkVerify。
export function verifyScope(report, commit) {
  const summary = publicVerification(report);
  if (report.commit !== commit || report.artifacts?.commit !== commit) {
    throw new Error("Linux 报告提交不匹配");
  }
  const names = new Set();
  for (const stage of report.stages) {
    if (!stage.name || names.has(stage.name)) throw new Error("验证阶段缺名或重复");
    names.add(stage.name);
    if (
      stage.retries || stage.retryReason || stage.runtimeFirstAttemptReport || stage.timedOut ||
      stage.error || stage.status === "failed"
    ) throw new Error("存在失败、超时或重试的验证阶段");
    if (stage.status === "skipped") {
      const id = headed.get(stage.name);
      if (!id || stage.reason !== `按用户要求不启动有头专项：scripts/e2e_${id}_canary.js`) {
        throw new Error("不允许跳过该验证阶段");
      }
    }
  }
  if (summary.status !== "partial" || summary.counts.skipped !== 14) {
    throw new Error("有头跳过范围不符");
  }
  if (!requiredChecks.every((name) => names.has(name))) {
    throw new Error("Linux 统一验证缺少必要阶段");
  }
  return summary;
}

export function evidencePath(file) {
  if (
    typeof file !== "string" ||
    !/^(?:verify(?:-[a-z0-9-]+)?|browser-toolbox-runtime-[a-f0-9]+\/(?:baseline-[1-9]-[1-9]-[1-3]|plan-[1-9]-runtime(?:-retry)?))\.json$/
      .test(file)
  ) {
    throw new Error("容器返回了非预期证据路径");
  }
  return file;
}

export function saveEvidence(logs, file, data) {
  const output = path.join(logs, evidencePath(file));
  Deno.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
  Deno.writeTextFileSync(output, JSON.stringify(data, null, 2) + "\n", {
    createNew: true,
    mode: 0o600,
  });
}

// 子进程的输出只经标准流返回。宿主只接收固定类型和相对文件名，拒绝容器指定的任意写入。
async function drain(stream, onLine) {
  let pending = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) onLine(line);
  }
  if (pending) onLine(pending);
}

async function runContainer(client, input, logs, report, stage, log) {
  const { prefix, options, imageId, policy } = client;
  const { commit, mode, linuxTarget, platform: { translated } } = report;
  const args = [
    ...prefix,
    ...dockerArgs({ input, imageId, policy, commit, mode, linuxTarget, translated }),
  ];
  const child = new Deno.Command("docker", {
    ...options,
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  return await readContainer(child, logs, report, stage, log);
}

export async function readContainer(child, logs, report, stage, log) {
  const { commit, mode } = report;
  const samples = new Set();
  let verification, captureError;
  function receive(line) {
    if (!line.startsWith(eventPrefix)) return log(line);
    try {
      const { kind, data } = clean(JSON.parse(line.slice(eventPrefix.length)));
      if (kind === "evidence") {
        saveEvidence(logs, data.file, data.data);
        if (data.file === "verify.json") verification = data.data;
        if (data.file.startsWith("browser-toolbox-runtime-")) samples.add(data.file);
        log("已回收 " + data.file);
      } else {
        if (!["environment", "history", "geometry"].includes(kind) || report[kind]) {
          throw new Error("未知或重复的容器事件");
        }
        report[kind] = data;
        log(kind + " " + JSON.stringify(data));
      }
    } catch (error) {
      // 继续排空管道，避免后续失败证据因单条格式异常而丢失。
      captureError ??= error;
    }
  }
  const [result, stdout, stderr] = await Promise.allSettled([
    child.status,
    drain(child.stdout, receive),
    drain(child.stderr, log),
  ]);
  for (const item of [result, stdout, stderr]) if (item.status === "rejected") throw item.reason;
  stage.exitCode = result.value.code;
  if (stage.exitCode === 124) stage.timedOut = true;
  if (verification) {
    // 主报告在 .logs 下自洽，顶层副本的所有样本引用都相对顶层报告重定位。
    const name = path.basename(logs);
    const nested = JSON.parse(
      JSON.stringify(
        verification,
        (_, value) =>
          typeof value === "string" && value.startsWith("browser-toolbox-runtime-")
            ? name + "/" + evidencePath(value)
            : value,
      ),
    );
    report.verification = name + "/verify.json";
    const { dirty, browser, artifacts, runtimeBaselineGroups } = nested;
    Object.assign(report, { dirty, browser, artifacts, runtimeBaselineGroups });
    for (const item of nested.stages) report.stages.push({ ...item, log: stage.log });
    report.summary = publicVerification(verification);
  }
  if (captureError) throw captureError;
  if (!result.value.success) throw new Error(`Linux 容器退出码 ${stage.exitCode}`);
  if (report.history?.HEAD !== commit) throw new Error("缺少 Git 历史核对证据");
  checkEnvironment(report.environment, report.linuxTarget);
  if (mode === "probe") {
    checkGeometry(report.geometry.box);
    return "passed";
  }
  if (!verification) throw new Error("未收到正式验证报告");
  if (verification.browser?.version !== report.environment.chrome) {
    throw new Error("正式验证浏览器版本与目标环境不符");
  }
  const { baselineCommit } = JSON.parse(
    Deno.readTextFileSync("tests/fixtures/runtime_compat_contracts.json"),
  );
  const history = report.history;
  if (
    history[baselineCommit] !== baselineCommit || !/^[a-f0-9]{40}$/.test(history["v0.1.16"]) ||
    !/^0603cf00[a-f0-9]{32}$/.test(history["0603cf00"])
  ) throw new Error("缺少冻结提交或标签的 Git 历史证据");
  // 本轮确实收到了引用的文件，不能用磁盘上同名的旧文件代替本批证据。
  const baselines = verification.runtimeBaselineGroups?.flatMap((group) => group.paths) ?? [];
  const candidates = verification.stages.map((item) => item.runtimeReport).filter(Boolean);
  const expected = new Set([...baselines, ...candidates]);
  if (
    baselines.length !== 9 || candidates.length !== 9 || expected.size !== 18 ||
    samples.size !== 18 || [...expected].some((file) => !samples.has(file))
  ) throw new Error("未完整回收九份冻结基线和九份运行时对照样本");
  // 正式入口使用宿主快照的工作区状态。旧回放仅有构建记录可与主报告交叉核对。
  checkVerify(logs, verification, {
    commit,
    dirty: report.source?.dirty ?? verification.artifacts?.workingTreeDirty,
  });
  return report.summary.status;
}

export async function reserveReport(file, workspace = root) {
  const base = path.join(workspace, preflightBase);
  if (path.normalize(file) !== file || !file.startsWith(base + path.SEPARATOR)) {
    throw new Error(`报告路径必须位于本机预检目录 ${preflightBase}/ 下`);
  }
  let dir = workspace;
  for (const part of path.relative(workspace, path.dirname(file)).split(path.SEPARATOR)) {
    dir = path.join(dir, part);
    try {
      if (!(await Deno.lstat(dir)).isDirectory) throw new Error("报告路径包含链接或非目录");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      await Deno.mkdir(dir, { mode: 0o700 });
    }
  }
  const logs = file.slice(0, -5) + ".logs";
  for (const target of [file, logs]) {
    try {
      await Deno.lstat(target);
      throw new Error("拒绝覆盖已有报告或日志目录");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  await Deno.mkdir(logs, { mode: 0o700 });
  return logs;
}

async function main() {
  const { file, mode } = parseArgs(Deno.args);
  if (Deno.cwd() !== root || (await git("rev-parse", "--show-toplevel")).trim() !== root) {
    throw new Error("请从当前仓库根目录运行");
  }
  await git("check-ignore", "-q", "--", path.relative(root, file));
  const commit = (await git("rev-parse", "HEAD")).trim();
  const logs = await reserveReport(file);
  const report = {
    mode,
    linuxTarget: null,
    commit,
    startedAt: now(),
    status: "failed",
    stages: [],
  };
  async function stage(name, filename, action) {
    const logFile = path.join(logs, filename + ".log");
    const log = (text) =>
      Deno.writeTextFileSync(logFile, redactLogIds(sanitize(text)) + "\n", { append: true });
    const record = {
      name,
      status: "failed",
      startedAt: now(),
      log: path.relative(path.dirname(file), logFile),
    };
    report.stages.push(record);
    const start = performance.now();
    console.log(name);
    log(record.startedAt + " " + name);
    try {
      const result = await action(record, log);
      record.status = "passed";
      return result;
    } catch (error) {
      record.error = sanitize(error.message);
      log(record.error);
      throw error;
    } finally {
      record.finishedAt = now();
      record.durationMs = Math.round(performance.now() - start);
      log(record.finishedAt + " " + record.status);
    }
  }
  let temporary;
  try {
    temporary = await Deno.makeTempDir({ dir: path.dirname(file), prefix: ".ci-linux-" });
    const input = path.join(temporary, "input");
    const client = await stage("本机 Docker 与镜像核对", "image", async (_, log) => {
      const client = await dockerClient(temporary, report);
      log(JSON.stringify(report.platform));
      return client;
    });
    await stage("冻结 Git 历史和当前工作区快照", "snapshot", async (_, log) => {
      report.source = await snapshot(input, commit);
      log(JSON.stringify(report.source));
    });
    const name = mode === "probe" ? "Linux 环境与划词原始窗口断言" : "Linux 独立无头统一验证";
    report.status = await stage(
      name,
      mode,
      (record, log) => runContainer(client, input, logs, report, record, log),
    );
  } catch (error) {
    report.error = sanitize(error.message);
  } finally {
    if (temporary) {
      try {
        await stage(
          "清理本次私有快照",
          "cleanup",
          () => Deno.remove(temporary, { recursive: true }),
        );
      } catch (error) {
        report.status = "failed";
        report.error = sanitize(error.message);
      }
    }
    report.finishedAt = now();
    await Deno.writeTextFile(file, JSON.stringify(report, null, 2) + "\n", {
      createNew: true,
      mode: 0o600,
    });
  }
  console.log("Linux 预检 " + report.status + " " + path.relative(root, file));
  if (report.status === "failed") throw new Error(report.error || "Linux 预检失败");
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(sanitize(error.message));
    Deno.exitCode = 1;
  }
}
