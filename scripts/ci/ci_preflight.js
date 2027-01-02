#!/usr/bin/env -S deno run --frozen -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 串行执行统一检查。--review 只复核原批次，预推示例始终新建批次。
import { createHash, createHmac, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as same } from "node:util";
import { assertRuntimeEvidence } from "./ci_runtime_evidence.js";
import { publicVerification } from "./ci_verification_report.js";
import { hintSnapshotMismatches } from "../../tests/e2e/helpers/hints_snapshot_comparison.js";
import { browserDigest } from "./ci_linux/prepare_seccomp.js";
import { isSourceFile } from "../release/source_filter.js";

const root = Deno.cwd();
const base = join(root, "local-development", "tracking", "preflight");
const defaultTarget = "ci-amd64-152";
const armTarget = "native-arm64-153";
const targetVariable = "BROWSER_TOOLBOX_CI_LINUX_TARGET";
const seccompVariable = "BROWSER_TOOLBOX_CI_SECCOMP_PROFILE";
const acceptanceMode = "manual-acceptance";
const acceptanceNotice = `[${acceptanceMode}] 人工验收仅执行 verify、stability，Linux 未运行。`;
const hostCommands = [
  ["verify", "scripts/ci/verify.js"],
  ["stability", "scripts/ci/ci_stability.js"],
];
const fullCommands = [...hostCommands, ["linux", "scripts/ci/ci_linux.js"]];
const now = () => new Date().toISOString();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// 一个入口进程只生成一个批次。密钥不落盘，同一批次中路径相等关系仍可复查。
const identityKey = randomBytes(32);
const decoder = new TextDecoder("utf-8", { fatal: true });

class Rejected extends Error {}
function requireCheck(valid, message) {
  if (!valid) throw new Rejected(message);
}

function git(...args) {
  const result = new Deno.Command("git", {
    args: ["--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" },
    stdin: "null",
  }).outputSync();
  requireCheck(result.success, "Git 读取失败或报告路径未被忽略");
  return decoder.decode(result.stdout);
}

function commit() {
  const value = git("rev-parse", "--verify", "HEAD").trim();
  requireCheck(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value), "HEAD 无效");
  return value;
}

// 以工作树实际内容为准，包含未跟踪文件、删除和可执行位。只把合并摘要写入报告。
function snapshot() {
  const head = commit();
  const names = new Set();
  for (
    const file of git("ls-files", "--cached", "--others", "--exclude-standard", "-z")
      .split("\0").filter(Boolean)
  ) {
    let include;
    try {
      include = isSourceFile(file);
    } catch (error) {
      throw new Rejected(error.message);
    }
    if (include) names.add(file);
  }
  const hash = createHash("sha256");
  let files = 0;
  for (const file of [...names].sort()) {
    let info;
    try {
      info = Deno.lstatSync(file);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      continue;
    }
    requireCheck(
      info.isFile && Deno.realPathSync(file) === join(root, file),
      "工作区存在符号链接或异常文件",
    );
    const bytes = Deno.readFileSync(file);
    // 与 ci_linux.js 的 copySources 逐字节一致，容器快照不能漏掉未提交源码。
    const mode = info.mode & 0o111 ? 0o755 : 0o644;
    hash.update(JSON.stringify([file, mode, bytes.length])).update(bytes);
    files++;
  }
  const dirty = git("status", "--porcelain=v1", "--untracked-files=all", "-z").length !== 0;
  requireCheck(files > 0 && head === commit(), "读取源码期间提交发生变化");
  return {
    commit: head,
    dirty,
    files,
    sourceSha256: hash.digest("hex"),
    runtime: { deno: Deno.version.deno, v8: Deno.version.v8, target: Deno.build.target },
  };
}

function freshJson(file, value) {
  const text = JSON.stringify(value, null, 2) + "\n";
  Deno.writeTextFileSync(file, text, { createNew: true, mode: 0o600 });
  return sha256(text);
}

function readJson(file) {
  requireCheck(Deno.lstatSync(file).isFile, "报告不是普通文件");
  return JSON.parse(Deno.readTextFileSync(file));
}

function checkLocation(file) {
  requireCheck(
    isAbsolute(file) && file === normalize(file) && file.startsWith(base + sep) &&
      !/[\r\n\0]/.test(file) && dirname(file) !== base && basename(file) !== "start.json" &&
      /^.+\.json$/.test(basename(file)),
    "请在 local-development/tracking/preflight/ 下使用独立目录和绝对 .json 路径",
  );
  requireCheck(
    Deno.realPathSync(git("rev-parse", "--show-toplevel").trim()) === root &&
      Deno.realPathSync(fileURLToPath(import.meta.url)) === join(root, "scripts/ci/ci_preflight.js"),
    "请在本脚本所属仓库的根目录运行",
  );
  git("check-ignore", "-q", "--", relative(root, file));
  let current = root;
  for (const part of relative(root, dirname(file)).split(sep)) {
    current = join(current, part);
    try {
      requireCheck(Deno.lstatSync(current).isDirectory, "报告目录不能经过符号链接");
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) break;
      throw error;
    }
  }
}

// 不透传已有浏览器会话、局部用例筛选、外部基线或有头授权。Linux 策略由其入口核验。
function environment(name, linuxTarget) {
  const env = Deno.env.toObject();
  delete env.CI_DENO_VOLUME;
  for (const key of Object.keys(env)) {
    if (!key.startsWith("BROWSER_TOOLBOX_")) continue;
    if (name === "linux" && key === seccompVariable) continue;
    delete env[key];
  }
  if (name === "linux" && linuxTarget === armTarget) env[targetVariable] = armTarget;
  if (name === "verify") env.BROWSER_TOOLBOX_VERIFY_NO_RETRY = "true";
  env.BROWSER_TOOLBOX_E2E_HEADLESS = "true";
  env.BROWSER_TOOLBOX_ALLOW_HEADED_TESTS = "false";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.DENO_FROZEN = "1";
  env.DENO_NO_UPDATE_CHECK = "1";
  return env;
}

const privateName =
  /(?:(?:access[_-]?|refresh[_-]?)?token|cookies?|authorization|password|credentials?|secret|api[_-]?key|userDataDir|browserPid|extensionId|(?:browser)?wsEndpoint)/i;
export const privateField = new RegExp("^" + privateName.source + "$", "i");
const assignment = new RegExp("\\b" + privateName.source + "\\\\*[\"']?\\s*[:=]", "i");

// 结构化证据可能含凭据对象、数组，或把内层错误再次序列化。仅替换命中的值，
// 保留同级时序和业务断言。普通诊断只截断含有敏感赋值的那一行。
export function redactPrivateFields(text) {
  if (!assignment.test(text)) return text;
  if (/^\s*[\[{]/.test(text)) {
    try {
      const data = JSON.parse(text);
      return JSON.stringify(data, (key, value) => {
        if (privateField.test(key)) return null;
        return typeof value === "string" ? redactPrivateFields(value) : value;
      }, text.includes("\n") ? 2 : undefined) + (text.endsWith("\n") ? "\n" : "");
    } catch { /* 普通日志或截断的 JSON 继续按行处理。 */ }
  }
  return text.split("\n").map((line) => {
    const start = line.search(assignment);
    return start < 0 ? line : line.slice(0, start) + "[已隐藏]";
  }).join("\n");
}

export function redact(text, raw) {
  // 原始路径仅用作同批次身份。匿名后仍能检查独立 profile、共用冻结构建和方案顺序。
  text = text.replace(
    /("(profile|extensionPath|\w+CompatPath)"\s*:\s*)"((?:[^"\\]|\\.)*)"/g,
    (match, prefix, key, value) => {
      if (!isAbsolute(value)) return match;
      const kind = key === "profile" ? "profiles" : "builds";
      const path = normalize(value);
      if (path === sep) return prefix + "null";
      const id = createHmac("sha256", identityKey).update(kind + "\0" + path).digest("hex");
      return prefix + JSON.stringify("/isolated/" + kind + "/" + id);
    },
  );
  if (raw) text = text.replaceAll(raw + sep, "");
  return redactPrivateFields(text).replaceAll(root, "/workspace")
    .replace(
      /(?:\/private)?\/(?:Users|home|root|var\/folders|tmp|run\/user)\/[^\s"'\\<>]*/g,
      "[本机路径]",
    )
    .replace(
      /(?:wss?|file|devtools|chrome-extension|https?):\/\/[^\s"'\\<>]+/gi,
      "[本地会话]",
    )
    .replace(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+/gi, "[本机地址]");
}

function* entries(dir, prefix = "") {
  for (const item of Deno.readDirSync(join(dir, prefix))) {
    const file = prefix + item.name;
    if (item.isDirectory) yield* entries(dir, file + "/");
    else {
      requireCheck(item.isFile, "证据目录含符号链接或异常文件");
      yield file;
    }
  }
}

// verify 会写出调试地址和本机绝对路径。整批保留所有 JSON 和样本，目录内引用改为相对路径。
// 先完整写入新的专属目录，再回收本次创建的临时副本，不修改已交付的任何文件。
function publishVerify(raw, output) {
  for (const file of entries(raw)) {
    const destination = join(output, file);
    Deno.mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    const source = Deno.readFileSync(join(raw, file));
    const data = file.endsWith(".json") || file.endsWith(".log")
      ? new TextEncoder().encode(redact(decoder.decode(source), raw))
      : source;
    Deno.writeFileSync(destination, data, { createNew: true, mode: 0o600 });
  }
  Deno.removeSync(raw, { recursive: true });
}

function evidence(dir) {
  requireCheck(Deno.lstatSync(dir).isDirectory, "阶段目录不允许使用符号链接");
  const files = [...entries(dir)].sort().map((
    file,
  ) => [file, sha256(Deno.readFileSync(join(dir, file)))]);
  return { count: files.length, sha256: sha256(JSON.stringify(files)) };
}

// 浏览器专项有时单独打印扩展编号。只处理普通输出，不改动结构化证据和路径标识。
export function redactLogIds(text) {
  return text.replace(/\b[a-p]{32}\b/g, "[扩展编号]");
}

function logLine(log, text) {
  let bytes = new TextEncoder().encode(redactLogIds(text) + "\n");
  while (bytes.length) bytes = bytes.subarray(log.writeSync(bytes));
}

async function drain(stream, log, raw) {
  let tail = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    const lines = (tail + chunk).split("\n");
    tail = lines.pop();
    for (const line of lines) logLine(log, redact(line, raw));
  }
  if (tail) logLine(log, redact(tail, raw));
}

// 保留原命令首行。人工验收在子进程启动前将本阶段与同批启动记录绑定。
function logHeader(record, script, acceptanceStart) {
  const command = `${record.startedAt} deno run --frozen -A ${script} --report ${record.report}`;
  if (!acceptanceStart) return command;
  const stamp = `${record.name} ${record.startedAt} startSha256=${acceptanceStart}`;
  return `${command}\n${acceptanceNotice} ${stamp}`;
}

async function execute(dir, record, script, acceptanceStart) {
  const out = join(dir, record.name);
  Deno.mkdirSync(out, { mode: 0o700 });
  using log = Deno.openSync(join(dir, record.log), { createNew: true, write: true, mode: 0o600 });
  const raw = record.name === "verify" ? Deno.makeTempDirSync({ dir, prefix: ".verify-" }) : null;
  logLine(log, logHeader(record, script, acceptanceStart));
  try {
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--frozen",
        "-A",
        script,
        "--report",
        join(raw ?? out, basename(record.report)),
      ],
      env: environment(record.name, record.linuxTarget),
      clearEnv: true,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    // 同一子进程的两条输出流必须同时排空。退出且日志写完后才允许进入下一阶段。
    const results = await Promise.allSettled([
      child.status,
      drain(child.stdout, log, raw),
      drain(child.stderr, log, raw),
    ]);
    requireCheck(results.every((result) => result.status === "fulfilled"), "子进程或日志采集异常");
    record.exitCode = results[0].value.code;
    logLine(log, `${now()} 退出码 ${record.exitCode}`);
  } finally {
    if (raw) publishVerify(raw, out);
  }
}

// 核对真实阶段名和唯一对应的脚本，不能只比较跳过总数或原因前缀。
export const headed = new Map([
  ["导航与补全 Canary 冻结旧新原生对照", "vomnibar"],
  ["标记 Canary 冻结旧新原生对照", "marks"],
  ["标记 Canary 完整导航与完成器依赖组对照", "vomnibar"],
  ["共享 UI Canary 组件、HUD、消息会话与框架焦点", "ui"],
  ["共享 UI Canary 完整标记依赖组对照", "marks"],
  ["共享 UI Canary 完整导航与完成器依赖组对照", "vomnibar"],
  ["帮助页独立控制器与旧新键盘页面对照", "help"],
  ["设置、Vimium 备份与附属说明旧新回退对照", "settings"],
  ["方案 9 新标签、自动 Vomnibar、启动与维护回退", "new_tab"],
  ["方案 9 帮助冻结对照与回退", "help"],
  ["方案 9 设置、旧 JSON、附属说明与同 ID 回退", "settings"],
  ["方案 9 完整共享 UI 依赖组", "ui"],
  ["方案 9 完整标记依赖组", "marks"],
  ["方案 9 完整导航与完成器依赖组", "vomnibar"],
]);

function millis(value) {
  const time = Date.parse(value);
  requireCheck(
    Number.isFinite(time) && new Date(time).toISOString() === value,
    "缺少有效的 UTC 时间",
  );
  return time;
}

function childTime(report, record) {
  const start = millis(record.startedAt);
  const end = millis(record.finishedAt);
  requireCheck(
    start <= millis(report.startedAt) && millis(report.startedAt) < millis(report.finishedAt) &&
      millis(report.finishedAt) <= end && end <= Date.now() &&
      Number.isSafeInteger(record.durationMs) && record.durationMs > 0 &&
      Math.abs(end - start - record.durationMs) < 1500,
    "报告时间不在本次子进程的实测时段内",
  );
}

// 汇总、子报告和实际步骤都不能把失败、超时或重试包装成通过。
function cleanAttempt(entry) {
  return entry && (entry.retries === undefined || entry.retries === 0) &&
    (entry.timedOut === undefined || entry.timedOut === false) &&
    (entry.exitCode === undefined || entry.exitCode === 0) &&
    !entry.retryReason && !entry.runtimeFirstAttemptReport && !entry.error;
}

function validateStages(report, allowHeaded) {
  requireCheck(cleanAttempt(report), "报告出现失败、超时或重试");
  const stages = report.stages;
  requireCheck(Array.isArray(stages) && stages.length > 0, "报告缺少验证阶段");
  const names = new Set();
  let skipped = 0;
  for (const stage of stages) {
    requireCheck(
      typeof stage.name === "string" && stage.name.trim() && !names.has(stage.name),
      "存在缺名或重复的阶段",
    );
    names.add(stage.name);
    requireCheck(!("exitCode" in stage) || stage.exitCode === 0, "阶段退出码异常");
    requireCheck(cleanAttempt(stage), "阶段出现失败、超时或重试");
    if (stage.status === "passed") continue;
    const id = headed.get(stage.name);
    requireCheck(
      allowHeaded && id && stage.status === "skipped" &&
        stage.reason === `按用户要求不启动有头专项：tests/e2e/canary/e2e_${id}_canary.js`,
      "含失败或未允许的跳过阶段",
    );
    skipped++;
  }
  requireCheck(
    (skipped === 0 || skipped === headed.size) &&
      report.status === (skipped ? "partial" : "passed"),
    "跳过范围或报告状态与阶段不一致",
  );
  return names;
}

function reference(dir, file) {
  requireCheck(
    typeof file === "string" && file && !isAbsolute(file) &&
      file.split(/[\\/]/).every((part) => part && part !== "." && part !== ".."),
    "证据引用必须是本阶段目录内的相对路径",
  );
  const target = join(dir, file);
  const info = Deno.lstatSync(target);
  requireCheck(info.isFile && info.size > 0, "证据文件为空或类型不符");
  return target;
}

const groups = ["1-3", "4-6", "7-9"];
// 两个平台共用最小完整清单。新增阶段可以随 verify.js 执行，撤销或更名须同步审查。
const canaries = ["输入", "查找", "选择", "提示", "导航与补全", "标记", "共享 UI"];
const dependencies = ["输入", " Find ", "选择", "提示"];
const runtimePlans = [
  "运行时适配 E2E 与性能",
  ...canaries.map((layer) => `${layer} Canary 运行时与冻结性能`),
  "方案 9 运行时与冻结性能",
];
export const requiredChecks = [
  "浏览器环境",
  "单元测试",
  "DOM 测试",
  "BrowserToolbox 适配测试",
  "构建归档测试",
  "本地化一致性",
  "静态发布审计",
  "性能回归",
  "产物构建与归档校验",
  "快捷工具 E2E",
  "工作台与跨工具联动 E2E",
  "本地二维码和 JSON 树 E2E",
  "标签管理与智能链接复制 E2E",
  "标签整理、关闭保护和工作区 E2E",
  "当前网页表格、图片和关键词 E2E",
  "智能划词 E2E",
  "智能划词同 ID 升级 E2E",
  "智能划词来源与开关 E2E",
  "智能划词选区保真 E2E",
  "智能划词授权与生命周期 E2E",
  "智能划词与全文搜索交接 E2E",
  "跨网页摘录与划词对比 E2E",
  "跨标签正文搜索 E2E",
  "跨标签正文搜索生命周期 E2E",
  "跨标签正文搜索摘录手稿 E2E",
  "跨标签正文搜索性能 E2E",
  "网页转 Markdown E2E",
  "网页转 Markdown 编辑器 E2E",
  "网页转 Markdown 模板 E2E",
  "网页转 Markdown 附件合成响应专项",
  "BrowserToolbox E2E",
  "设置引导与站点规则 E2E",
  "超级拖拽尺寸调整 E2E",
  "超级拖拽放大图片平移 E2E",
  "超级拖拽提示 E2E",
  "配置同 ID 升级与持久恢复 E2E",
  "命令身份、组件授权与文档恢复 E2E",
  ...canaries.map((layer) => `${layer} Canary 隔离构建`),
  "输入 Canary 旧新真实按键对照",
  "输入 Canary 命令与文档恢复",
  "查找 Canary 旧新 HUD 和输入对照",
  "查找 Canary 命令、无痕历史与文档恢复",
  "选择 Canary 旧新原生选区与复制对照",
  "提示 Canary 冻结旧新原生提示对照",
  ...canaries.flatMap((layer, i) =>
    dependencies.slice(0, i).map((dep) => `${layer} Canary 完整${dep}依赖组对照`)
  ),
  ...canaries.slice(2).map((layer) => `${layer} Canary 命令与原生文档恢复`),
  ...groups.flatMap((group, i) => [
    `冻结旧运行时性能基线（${group}）`,
    ...runtimePlans.slice(i * 3, i * 3 + 3),
  ]),
  "方案 9 页面与新标签整组隔离构建",
  "方案 9 命令与原生文档恢复",
  ...dependencies.map((dep) => `方案 9 完整${dep}依赖组`),
  "方案 1 与方案 9 动态编辑器对照",
  ...headed.keys(),
];

// GitHub CI 和 Linux 共用无头阶段清单。完整预检还会用 checkVerify 核对落盘证据。
export function verifyScope(report, commit) {
  if (report.scope !== undefined && report.scope !== "full") throw new Error("要求全量无头验证");
  const summary = publicVerification(report);
  if (report.commit !== commit || report.artifacts?.commit !== commit) {
    throw new Error("报告提交不匹配");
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
      if (!id || stage.reason !== `按用户要求不启动有头专项：tests/e2e/canary/e2e_${id}_canary.js`) {
        throw new Error("不允许跳过该验证阶段");
      }
    }
  }
  if (summary.status !== "partial" || summary.counts.skipped !== 14) {
    throw new Error("有头跳过范围不符");
  }
  if (!requiredChecks.every((name) => names.has(name))) {
    throw new Error("统一验证缺少必要阶段");
  }
  return summary;
}

// 在两种环境都读取本批次的 18 份原始记录。每组三个候选必须按方案顺序共用同一组冻结数据。
function verifyEvidence(dir, data, version) {
  const sets = data.runtimeBaselineGroups;
  const plans = data.stages.filter((stage) => stage.runtimeReport);
  requireCheck(
    Array.isArray(sets) && sets.length === 3 && plans.length === 9 &&
      plans.every((stage, index) => runtimePlans[index] === stage.name),
    "缺失运行时分组证据或候选顺序不符",
  );
  const profiles = new Set(), builds = new Set();
  const candidateChecks = registeredChecks("runtime_host");
  // 冻结脚本不跑组件延迟聚焦及后六个新运行时专项。
  const frozenChecks = [...candidateChecks.slice(0, 5), ...candidateChecks.slice(6, 9)];
  const paths = {};
  const folder = dirname(sets[0].paths[0]);
  requireCheck(/^browser-toolbox-runtime-[a-f0-9]+$/.test(folder), "运行时报告目录不符");
  let previous = millis(data.startedAt);
  let frozen;
  function sample(file, suffix, baseline) {
    requireCheck(file === folder + "/" + suffix, "运行时证据重复或错位");
    const item = readJson(reference(dir, file));
    const start = millis(item.startedAt);
    requireCheck(
      cleanAttempt(item) && item.status === "passed" && item.baseline === baseline &&
        item.browser === `Chrome/${version}` && item.performance?.absoluteBudgetPassed === true &&
        start > previous && start < millis(data.finishedAt) &&
        typeof item.profile === "string" && !!item.profile.trim() &&
        typeof item.extensionPath === "string" && !!item.extensionPath.trim(),
      "运行时证据的身份、顺序、时段或绝对预算异常",
    );
    requireCheck(
      completeChecks(item.checks, baseline ? frozenChecks : candidateChecks),
      "运行时行为检查缺失、失败或次序不符",
    );
    const profile = join("/", item.profile.replaceAll("\\", "/"));
    const build = join("/", item.extensionPath.replaceAll("\\", "/"));
    frozen ??= build;
    requireCheck(
      !profiles.has(profile) &&
        (baseline ? build === frozen : build !== frozen && !builds.has(build)),
      "复用运行时 profile、混用冻结构建或重复候选构建",
    );
    previous = start;
    profiles.add(profile);
    builds.add(build);
    return item;
  }
  for (const [i, group] of groups.entries()) {
    const set = sets[i];
    const index = data.stages.findIndex((item) => item.name === `冻结旧运行时性能基线（${group}）`);
    const stage = data.stages[index];
    requireCheck(
      cleanAttempt(set) && set.group === group && set.status === "passed" &&
        Array.isArray(set.paths) &&
        set.paths.length === 3 &&
        stage?.group === group && same(stage.paths, set.paths),
      "冻结基线不完整",
    );
    requireCheck(
      plans.slice(i * 3, i * 3 + 3).every((plan, j) => data.stages[index + 1 + j] === plan),
      "冻结基线与同组三个候选阶段不相邻",
    );
    const baselines = set.paths.map((file, j) =>
      sample(file, `baseline-${group}-${j + 1}.json`, true)
    );
    for (let plan = i * 3 + 1; plan <= i * 3 + 3; plan++) {
      const record = plans[plan - 1];
      const candidate = sample(record.runtimeReport, `plan-${plan}-runtime.json`, false);
      paths[plan] = candidate.extensionPath;
      requireCheck(
        record.runtimeBaseline?.group === group && same(record.runtimeBaseline.paths, set.paths) &&
          same(candidate.performance.baselineComparison?.paths, set.paths),
        "运行时基线引用与实际采样不符",
      );
      try {
        assertRuntimeEvidence(baselines, candidate, plan);
      } catch (error) {
        throw new Rejected(`方案 ${plan} 运行时原始采样或性能复算失败`, { cause: error });
      }
    }
  }
  return paths;
}

// 文件名绑定候选和对照方案，路径来自同批次的九份运行时样本。
const layers = ["input", "find", "visual", "hints"];
const details = [
  ["configuration"],
  ["command-runtime", 1],
  ["canary-command-runtime", 2],
  ["input-canary", 2, 1],
  ["pages-dynamic-editors", 9, 1],
  ...["find", "visual", "hints", "vomnibar", "marks", "ui", "pages"].flatMap((name, index) => [
    [name + "-command-runtime", index + 3],
    ...(index < 3 ? [[name + "-canary", index + 3, index + 2]] : []),
    ...layers.slice(0, index + 1).map((layer, i) => [name + "-" + layer, index + 3, i + 1]),
  ]),
];
export const requiredReports = details.map(([name]) => "verify-" + name + ".json");

// 供本机和 Linux 回收共用。dir 是内层 verify.json 所在目录，source 只需 commit、dirty。
export function checkVerify(dir, report, source) {
  const names = validateStages(report, true);
  // 上面已逐项核对跳过名单和原因。强制无头的本机与容器内层均不能报全通过。
  requireCheck(report.status === "partial", "强制无头验证必须跳过原 14 项有头专项");
  const browser = /^Google Chrome for Testing (\d+\.\d+\.\d+\.\d+)$/.exec(report.browser?.version)
    ?.[1];
  const store = report.artifacts?.artifacts?.find((item) => item.kind === "chrome-store");
  requireCheck(
    browser && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.commit) &&
      report.commit === source.commit && typeof source.dirty === "boolean" &&
      report.dirty === source.dirty && report.artifacts.commit === source.commit &&
      report.artifacts.workingTreeDirty === report.dirty && /^[a-f0-9]{64}$/.test(store?.sha256) &&
      report.stages.every((stage) => stage.status === "skipped" || nonnegative(stage.durationMs)),
    "CFT、工作区或构建证据不符",
  );
  requireCheck(requiredChecks.every((name) => names.has(name)), "统一验证范围不完整");
  const paths = verifyEvidence(dir, report, browser);
  checkDetails(dir, report, browser, paths);
  return { browser, sha256: store.sha256, dirty: report.dirty };
}

// 只读取专项登记名，不导入浏览器脚本。两处循环生成的检查按脚本中的实际执行顺序展开。
function registeredChecks(id) {
  const text = Deno.readTextFileSync(`tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`);
  const names = Array.from(text.matchAll(/\bcheck\(\s*"([^"\n]+)"/g), (m) => m[1]);
  if (id === "command_runtime") {
    names.splice(
      6,
      0,
      ...["前", "后"].map((when) => `副作用${when}真实终止后台，结果未知且同 ID 不重放`),
    );
  } else if (id === "dynamic_editors_canary") {
    names.unshift(
      ...["input", "textarea", "editable"].map((kind) => `主文档动态 ${kind} 插入及替换`),
    );
  }
  return names;
}

function completeChecks(checks, names, implementation) {
  return names.length > 0 && Array.isArray(checks) && checks.length === names.length &&
    checks.every((check, i) =>
      cleanAttempt(check) && check.status === "passed" && check.name === names[i] &&
      check.implementation === implementation
    );
}

function pairChecks(detail, previous, plan, dynamic) {
  const [script, frozen, candidate, common] = dynamic ? ["dynamic_editors", "方案1", "方案9", 6] : [
    null,
    ["input", "兼容", "Canary", 8],
    ["find", "旧 Find（方案2）", `独立 Find（方案${plan}）`, 9],
    ["visual", "旧 Visual（方案3）", `独立 Visual（方案${plan}）`, 17],
  ][previous];
  const names = registeredChecks(script + "_canary");
  // 仅方案 7 的旧 Visual 对照额外执行一次复制压力复验。
  const stress = "连续 Find 往返后真实复制压力复验";
  const regular = names.filter((name) => name !== stress);
  const left = previous === 3 && plan === 7 ? names.slice(0, common + 1) : regular.slice(0, common);
  return detail.browsers[0].implementation === frozen &&
    detail.browsers[1].implementation === candidate &&
    completeChecks(detail.checks.slice(0, left.length), left, frozen) &&
    completeChecks(detail.checks.slice(left.length), regular, candidate);
}

function checkDetails(dir, report, browser, paths) {
  const version = "Chrome/" + browser;
  const sourceText = Deno.readTextFileSync("tests/e2e/canary/e2e_hints_canary.js");
  for (const [index, file] of requiredReports.entries()) {
    const [name, plan, previous] = details[index];
    const detail = readJson(reference(dir, file));
    const start = millis(detail.startedAt);
    const pair = detail.browsers;
    requireCheck(
      millis(report.startedAt) <= start && start <= millis(report.finishedAt) &&
        cleanAttempt(detail) && detail.status === "passed" && Array.isArray(detail.checks) &&
        detail.checks.length &&
        detail.checks.every((check) => cleanAttempt(check) && check.status === "passed"),
      `专项报告 ${file} 不完整或未通过`,
    );
    if (previous === 4) {
      const result = hintsChecks({ hints: detail, source: sourceText }, browser, paths, plan);
      requireCheck(result.valid, `提示专项 ${file} 的方案、检查明细或对照不符`);
    } else if (previous) {
      requireCheck(
        Array.isArray(pair) && pair.length === 2 &&
          [previous, plan].every((id, i) =>
            pair[i]?.version === version &&
            pair[i].extensionPath === paths[id]
          ) &&
          pairChecks(detail, previous, plan, name === "pages-dynamic-editors") &&
          (name === "pages-dynamic-editors" || detail.comparisons?.equal === true),
        `专项报告 ${file} 的浏览器、检查明细或对照构建错配`,
      );
    } else {
      requireCheck(
        detail.browser === version &&
          (plan
            ? detail.extensionPath === paths[plan] &&
              completeChecks(detail.checks, registeredChecks("command_runtime"))
            : !detail.extensionPath && Array.isArray(detail.versions) &&
              same(detail.versions.map((item) => item?.version), [
                "1.3.0",
                "1.3.1",
                "1.3.2",
                "1.3.3",
                "1.3.3",
              ]) && completeChecks(detail.checks, registeredChecks("configuration_migration"))),
        `专项报告 ${file} 的版本、检查明细或构建错配`,
      );
    }
  }
}

// 依次核对脚本、最少业务检查数和实际启动次数。交接含无痕对照，提示含冻结和候选各一次。
const suites = [
  ["smart_selection", "智能划词 E2E", 14, 1],
  ["smart_selection_lifecycle", "智能划词授权与生命周期 E2E", 5, 1],
  ["smart_selection_handoff", "智能划词与全文搜索交接 E2E", 13, 2],
  ["tab_full_text_search", "跨标签正文搜索 E2E", 19, 1],
  ["tab_full_text_lifecycle", "跨标签正文搜索生命周期 E2E", 20, 1],
  ["hints_canary", "方案 9 完整提示依赖组", 37, 2],
];
const focusCheck = "悬停和聚焦独立路由及 Esc 退出";
const nonnegative = (value) => Number.isSafeInteger(value) && value >= 0;

// 两种划词脚本的准备步骤不同。步骤完成时间来自同一单调时钟，允许毫秒取整后相同。
const preparation = {
  smart_selection: ["首次激活", "加载来源页", "设置视口", "激活来源页"],
  smart_selection_lifecycle: ["设置视口", "激活来源页", "加载来源页"],
};
const adjust = ["建立窗口会话", "查询外窗", "恢复普通窗口", "调整外窗"];
const stepNames = new Set([...Object.values(preparation).flat(), ...adjust]);
const suiteName = (id) => suites.find(([key]) => key === id)?.[1].replace(" E2E", "");

function validViewport(trace, id) {
  const expected = preparation[id];
  if (
    !expected || trace?.suite !== suiteName(id) ||
    !Array.isArray(trace.steps) || !nonnegative(trace.polls) || !nonnegative(trace.elapsedMs) ||
    ["onFailure", "failedAtMs", "failedStep", "detachFailed", "errorType", "reason"].some((key) =>
      key in trace
    )
  ) return false;
  const fits = (box) =>
    box.innerWidth === 1280 && box.innerHeight === 900 &&
    box.outerWidth >= box.innerWidth && box.outerHeight >= box.innerHeight;
  let last = 0, index = 0;
  const timed = (entry) => {
    if (!nonnegative(entry?.elapsedMs) || entry.elapsedMs < last) return false;
    last = entry.elapsedMs;
    return last <= trace.elapsedMs;
  };
  const measure = (box) =>
    timed(box) && ["innerWidth", "innerHeight", "outerWidth", "outerHeight"]
      .every((key) => nonnegative(box[key]));
  const step = (name) => trace.steps[index]?.name === name && timed(trace.steps[index++]);
  if (!measure(trace.initial) || !expected.every(step) || !measure(trace.before)) return false;
  if (fits(trace.before)) {
    return trace.polls === 0 && !("after" in trace) && !("firstMismatch" in trace) &&
      index === trace.steps.length;
  }
  // 只允许一次调整。多次轮询时还应保留首次未达到目标的读数。
  return trace.polls > 0 &&
    adjust.every((name) =>
      name === "恢复普通窗口" && trace.steps[index]?.name !== name || step(name)
    ) && index === trace.steps.length &&
    (trace.polls === 1
      ? !("firstMismatch" in trace)
      : measure(trace.firstMismatch) && !fits(trace.firstMismatch)) &&
    measure(trace.after) && fits(trace.after);
}

// 日志仅留已知名称和数值。先判断原始证据，不能因删去异常字段而把失败改成通过。
export function selectionEvidence(raw, id) {
  const pick = (data, keys) =>
    Object.fromEntries(
      keys.filter((key) => Number.isFinite(data?.[key])).map((key) => [key, data[key]]),
    );
  const trace = pick(raw, ["elapsedMs", "polls", "failedAtMs"]);
  if (raw.suite === suiteName(id)) trace.suite = raw.suite;
  if (Array.isArray(raw.steps)) {
    trace.steps = raw.steps.map((step) => ({
      name: stepNames.has(step?.name) ? step.name : "",
      ...pick(step, ["elapsedMs"]),
    }));
  }
  for (const key of ["initial", "before", "firstMismatch", "after", "onFailure"]) {
    if (raw[key]) {
      trace[key] = pick(raw[key], [
        "outerWidth",
        "outerHeight",
        "innerWidth",
        "innerHeight",
        "screenWidth",
        "screenHeight",
        "devicePixelRatio",
        "documentMs",
        "elapsedMs",
      ]);
    }
  }
  trace.passed = raw.status === "passed" && validViewport(raw, id);
  return trace;
}

// 方案 4 不运行五条独立提示特有用例。按登记顺序逐条核对，不能用同名重复或调组凑足计数。
function hintSequence(checks, names, proof) {
  const candidate = [...names];
  const frozen = candidate.filter((name) =>
    !/冷启动|原生拒绝复制|快速过滤|悬停和聚焦|晚到激活/.test(name)
  );
  return names.has(focusCheck) && frozen.length >= 16 && candidate.length >= 21 &&
    proof.frozen === frozen.length && proof.candidate === candidate.length &&
    checks.length === frozen.length + candidate.length &&
    checks.every((check, i) =>
      i < frozen.length
        ? check.plan === 4 && check.name === frozen[i]
        : check.plan === proof.candidatePlan && check.name === candidate[i - frozen.length]
    );
}

export function hintsChecks({ hints, source }, version, paths, candidatePlan) {
  const names = new Set(Array.from(source.matchAll(/await check\(\s*"([^"\n]+)"/g), (m) => m[1]));
  const snapshots = Array.from(source.matchAll(/await snapshot\(\s*"([^"\n]+)"/g), (m) => m[1]);
  const fullFrames = (frames) =>
    Array.isArray(frames) && frames.length === 3 &&
    ["/fixture", "/child", "/cross"].every((path) => frames.some((frame) => frame?.path === path));
  const browsers = hints?.browsers;
  const labels = ["冻结 Hints（方案4）", `独立 Hints（方案${candidatePlan}）`];
  const plans = [4, candidatePlan];
  const plansVerified = paths[4] !== paths[candidatePlan] && Array.isArray(browsers) &&
    browsers.length === 2 &&
    plans.every((plan, i) => {
      const browser = browsers[i];
      return browser?.implementation === labels[i] && browser.headed === false &&
        !!paths[plan] && browser.extensionPath === paths[plan] &&
        browser.version === `Chrome/${version}` &&
        fullFrames(browser.initial) &&
        browser.initial.every((frame) => frame?.plan === plan);
    });
  const raw = Array.isArray(hints?.checks) ? hints.checks : [];
  const checks = [];
  for (const entry of raw) {
    const plan = plans[labels.indexOf(entry?.implementation)];
    if (
      plan && entry.status === "passed" && names.has(entry.name) && nonnegative(entry.durationMs)
    ) {
      checks.push({ plan, name: entry.name, durationMs: entry.durationMs });
    }
  }
  // 核对两侧各自的副本后，按现场规则重算差异，不信任报告自报的相等标志。
  const comparisons = hints?.comparisons;
  const equal = comparisons?.equal === true && Array.isArray(comparisons.mismatches) &&
    !comparisons.mismatches.length &&
    [comparisons.compat, comparisons.canary].every((values, i) =>
      values?.frameFocus === true && snapshots.every((key) => fullFrames(values[key])) &&
      same(values, browsers?.[i]?.values)
    ) && hintSnapshotMismatches(hints).length === 0;
  const frozen = checks.filter((entry) => entry.plan === 4).length;
  const focused = checks.some((entry) => entry.plan === candidatePlan && entry.name === focusCheck);
  const evidence = {
    plansVerified,
    frozenPlan: 4,
    candidatePlan,
    frozen,
    candidate: checks.length - frozen,
    passed: checks.length,
    equal,
    focused,
  };
  return {
    valid: hints?.status === "passed" && plansVerified && equal && focused &&
      checks.length === raw.length && hintSequence(checks, names, evidence),
    evidence,
    checks,
  };
}

export function checkStability(report, build) {
  validateStages(report, false);
  const prep = report.stages[0]?.evidence;
  requireCheck(
    report.rounds === 3 && report.stages.length === 2 + 3 * suites.length &&
      report.stages[0].name === "独立无头浏览器与隔离构建" &&
      report.stages.at(-1).name === "清理本次隔离资源" &&
      prep?.browser === build.browser && prep.sha256 === build.sha256 &&
      prep.dirty === build.dirty &&
      prep.defaultPlan === 1 && prep.frozenPlan === 4 && prep.candidatePlan === 9,
    "稳定性专项构建或轮数不符",
  );
  let previous = millis(report.startedAt);
  for (const [index, stage] of report.stages.entries()) {
    requireCheck(
      nonnegative(stage.durationMs) && previous <= millis(stage.startedAt) &&
        millis(stage.startedAt) <= millis(stage.finishedAt) &&
        millis(stage.finishedAt) <= millis(report.finishedAt),
      "稳定性专项时间重叠或越界",
    );
    previous = millis(stage.finishedAt);
    if (index === 0 || index === report.stages.length - 1) continue;
    const round = Math.ceil(index / suites.length);
    const [suite, label, minimum, launches] = suites[(index - 1) % suites.length];
    const proof = stage.evidence;
    requireCheck(
      stage.round === round && stage.name === `第 ${round} 轮 · ${label}` &&
        stage.script === `tests/e2e/${suite.endsWith("_canary") ? "canary" : "core"}/e2e_${suite}.js` && stage.exitCode === 0 &&
        stage.timedOut === false && proof?.launches === launches && proof.forced === false &&
        proof.cleanupFailed === false && nonnegative(proof.passed) && proof.passed >= minimum,
      "稳定性专项缺失、顺序错误、启动或清理异常，或检查数不足",
    );
    if (suite === "hints_canary") {
      requireCheck(
        proof.plansVerified === true && proof.equal === true && proof.focused === true &&
          proof.frozenPlan === 4 && proof.candidatePlan === 9 &&
          nonnegative(proof.frozen) && proof.frozen >= 16 && nonnegative(proof.candidate) &&
          proof.candidate >= 21 && proof.frozen + proof.candidate === proof.passed,
        "提示冻结对照、聚焦或通过数不符",
      );
    } else {
      requireCheck(
        proof.completed === true && proof.passed === proof.expected &&
          Array.isArray(proof.failed) && !proof.failed.length,
        "稳定性专项通过数与预期不符",
      );
      if (suite === "smart_selection" || suite === "smart_selection_lifecycle") {
        requireCheck(
          proof.viewport?.passed === true && validViewport(proof.viewport, suite),
          "划词窗口尺寸、时序或实际回读证据不完整",
        );
      }
    }
  }
}

// 校验已保存的逐条日志，计数相同但漏掉聚焦用例或重复其他用例也应失败。
function checkStabilityLogs(dir, report) {
  const logs = new Set();
  const expected = new Map();
  for (const stage of report.stages) {
    const record = readJson(reference(dir, stage.log));
    requireCheck(
      cleanAttempt(record) && !logs.has(stage.log) &&
        Object.keys(stage).every((key) => same(stage[key], record[key])),
      "稳定性阶段和日志内容不一致",
    );
    logs.add(stage.log);
    if (!stage.script) continue;
    const hints = stage.script === "tests/e2e/canary/e2e_hints_canary.js";
    if (!expected.has(stage.script)) {
      const source = Deno.readTextFileSync(stage.script);
      const pattern = hints ? /await check\(\s*"([^"\n]+)"/g : /await stage\(\s*"([^"\n]+)"/g;
      expected.set(stage.script, new Set(Array.from(source.matchAll(pattern), (m) => m[1])));
    }
    const names = expected.get(stage.script);
    const proof = stage.evidence;
    const checks = record.checks;
    requireCheck(
      Array.isArray(checks) && checks.length === proof.passed &&
        checks.every((check) =>
          cleanAttempt(check) && names.has(check.name) &&
          (nonnegative(check.durationMs) ||
            (stage.script === "tests/e2e/core/e2e_tab_full_text_lifecycle.js" &&
              check.durationMs === undefined))
        ),
      "稳定性日志缺少已登记的用例或计时",
    );
    if (hints) {
      requireCheck(
        hintSequence(checks, names, proof),
        "提示逐条日志缺失或聚焦用例不符",
      );
    } else {
      requireCheck(
        proof.expected === names.size &&
          new Set(checks.map((check) => check.name)).size === names.size,
        "稳定性日志数量与脚本实际登记不符",
      );
    }
  }
}

// 额外原生对照仅采用显式选择的目标。目标、引擎、容器架构及浏览器版本互相印证。
export function validateLinuxTarget(report, target) {
  const native = target === armTarget;
  const env = report.environment;
  const platform = report.platform;
  requireCheck(
    (native || target === defaultTarget) && report.linuxTarget === target &&
      env?.linuxTarget === target && /^sha256:[a-f0-9]{64}$/.test(platform?.imageId) &&
      platform?.platform === (native ? "linux/arm64" : "linux/amd64") &&
      platform.image === "browser-toolbox-ci:ubuntu26.04-" + (native ? "arm64-153" : "amd64") &&
      env?.os === "ubuntu" && env.release === "26.04" && env.deno === "2.9.5" &&
      env.display === "1920x1080x24" && env.arch === (native ? "aarch64" : "x86_64") &&
      env.kernelArch === env.arch &&
      env.chrome === "Google Chrome for Testing " + (native ? "153.0.8010.52" : "152.0.7977.64"),
    "Linux 目标、环境或浏览器版本不符",
  );
  if (native) {
    const nativeHost = platform.host === "darwin/aarch64" && platform.hostKernelArch === "arm64" ||
      platform.host === "linux/aarch64" && platform.hostKernelArch === "aarch64";
    requireCheck(
      platform.translated === false && platform.engine === "linux/arm64" &&
        nativeHost,
      "原生 ARM64 对照必须在本机 ARM64 引擎和原生内核内运行",
    );
  } else {
    requireCheck(
      ["linux/amd64", "linux/arm64"].includes(platform.engine) &&
        platform.translated ===
          (!platform.host.endsWith("/x86_64") || platform.engine !== platform.platform),
      "默认 Linux 引擎与转译标记不一致",
    );
  }
}

// 只检查完整采集器写出的外层证据。探针和仅核对目标的平台调用不要求容器内验证明细。
export function validateLinuxReport(report, source, target, inner, seccomp) {
  validateLinuxTarget(report, target);
  validateStages(report, true);
  const parent = report.stages[2];
  const history = report.history;
  const { baselineCommit } = readJson("tests/fixtures/runtime_compat_contracts.json");
  // 两个旧版本的提交已冻结。只看短前缀或标签名无法识别移到其他提交的对照。
  requireCheck(
    report.mode === "verify" && report.commit === source.commit &&
      history?.HEAD === source.commit &&
      history[baselineCommit] === baselineCommit &&
      history["v0.1.16"] === "8b6b461cd6641e2ecd284e15ab523d80ce715dbf" &&
      history["0603cf00"] === "0603cf00f64bb8eca45ad0b306472b033927fc1b" &&
      report.source?.files === source.files && report.source.sha256 === source.sourceSha256 &&
      report.source.dirty === source.dirty &&
      report.platform.host === Deno.build.os + "/" + Deno.build.arch &&
      ["docker-default", browserDigest].includes(report.platform.seccomp) &&
      (seccomp === undefined || report.platform.seccomp === seccomp) &&
      (report.platform.translated ? /^bsdtar \d/ : /^tar \(GNU tar\) \d/).test(
        report.environment.tar,
      ),
    "Linux 正式验证、环境、Git 历史或工作区快照不符",
  );
  const wrappers = [
    ["本机 Docker 与镜像核对", "image"],
    ["冻结 Git 历史和当前工作区快照", "snapshot"],
    ["Linux 独立无头统一验证", "verify"],
    ["清理本次私有快照", "cleanup"],
  ];
  requireCheck(
    report.stages.length === inner.stages.length + wrappers.length && parent?.exitCode === 0,
    "Linux 准备、验证或清理阶段不完整",
  );
  let end = millis(report.startedAt);
  for (const [i, [name, log]] of wrappers.entries()) {
    const stage = i === 3 ? report.stages.at(-1) : report.stages[i];
    requireCheck(
      stage.name === name && stage.log === `linux.logs/${log}.log` &&
        stage.status === "passed" && nonnegative(stage.durationMs) &&
        end <= millis(stage.startedAt) && millis(stage.startedAt) <= millis(stage.finishedAt) &&
        millis(stage.finishedAt) <= millis(report.finishedAt),
      "Linux 准备、验证或清理阶段顺序、时段或日志不符",
    );
    end = millis(stage.finishedAt);
  }
  childTime(inner, parent);
}

function checkLinux(report, source, dir, target, seccomp) {
  requireCheck(report.verification === "linux.logs/verify.json", "缺少容器的原始统一验证报告");
  const file = reference(dir, report.verification);
  const inner = readJson(file);
  validateLinuxReport(report, source, target, inner, seccomp);
  // 重新从内层生成计数、包摘要和每类跳过数。逐条还原外层相对路径再比对全部阶段，
  // 避免 14 项跳过总数相同但脚本、原因、样本路径或其他证据有差异。
  const nested = JSON.parse(
    JSON.stringify(
      inner,
      (_, value) =>
        typeof value === "string" && value.startsWith("browser-toolbox-runtime-")
          ? "linux.logs/" + value
          : value,
    ),
  );
  requireCheck(
    inner.commit === source.commit && inner.status === report.status &&
      inner.browser?.version === report.environment.chrome &&
      same(report.summary, publicVerification(inner)) &&
      ["dirty", "browser", "artifacts", "runtimeBaselineGroups"].every((key) =>
        same(report[key], nested[key])
      ) &&
      nested.stages.every((stage, i) =>
        same(report.stages[3 + i], { ...stage, log: "linux.logs/verify.log" })
      ),
    "Linux 汇总、原始报告或阶段明细不一致",
  );
  return checkVerify(dirname(file), inner, source);
}

function inspect(dir, record, source, build, seccomp, acceptance) {
  const childDir = join(dir, record.name);
  const tree = evidence(childDir);
  const file = reference(dir, record.report);
  reference(dir, record.log);
  const report = readJson(file);
  requireCheck(report.commit === source.commit, "子报告提交与本轮 HEAD 不符");
  childTime(report, record);
  if (record.name === "verify") {
    build = checkVerify(childDir, report, source);
    // checkVerify 已逐名核必需项并排除重名。人工验收还须排除额外成功项。
    if (acceptance) {
      requireCheck(report.stages.length === requiredChecks.length, "人工验收验证范围不符");
    }
  } else {
    requireCheck(Array.isArray(report.stages), "子报告阶段缺失");
    for (const stage of report.stages) reference(childDir, stage.log);
    if (record.name === "stability") {
      checkStability(report, build);
      checkStabilityLogs(childDir, report);
    } else build = checkLinux(report, source, childDir, record.linuxTarget, seccomp);
  }
  return { status: report.status, reportSha256: sha256(Deno.readFileSync(file)), tree, build };
}

function stagePaths(name) {
  return { name, report: `${name}/${name}.json`, log: `${name}/${name}.log` };
}

function resultStatus(stages) {
  return stages.some((stage) => stage.status === "partial") ? "partial" : "passed";
}

// 必须有原始启动记录，不能事后为零散报告补写摘要。每轮完成时再核对文件是否在后续阶段被改写。
function checkBatch(file, result, { acceptance, commands }) {
  const dir = dirname(file);
  const original = join(dir, "start.json");
  const start = readJson(original);
  const validMode = acceptance
    ? start.mode === acceptanceMode && start.linuxTarget === null && start.seccomp === null
    : [defaultTarget, armTarget].includes(start.linuxTarget) &&
      (start.mode === "manual" || (start.mode === "pre-push" && !start.source.dirty &&
        start.linuxTarget === defaultTarget));
  requireCheck(
    result.startSha256 === sha256(Deno.readFileSync(original)) &&
      start.commit === result.commit && start.startedAt === result.startedAt &&
      start.commit === start.source.commit && same(start.source, result.before) &&
      same(result.before, result.after) && start.mode === result.mode &&
      start.linuxTarget === result.linuxTarget && start.seccomp === result.seccomp &&
      cleanAttempt(start) && validMode,
    "缺少匹配的原始运行摘要",
  );
  if (acceptance) {
    requireCheck(
      ![...Deno.readDirSync(dir)].some((entry) => entry.name.toLowerCase() === "linux"),
      "人工验收批次不能含 Linux 阶段",
    );
  }
  requireCheck(
    Array.isArray(result.stages) && result.stages.length === commands.length &&
      result.status === resultStatus(result.stages) && cleanAttempt(result),
    "本批次检查未成功完成",
  );
  let previous = millis(result.startedAt);
  for (const [index, [name, script]] of commands.entries()) {
    const record = result.stages[index];
    const expected = stagePaths(name);
    requireCheck(
      record.name === name && record.report === expected.report && record.log === expected.log &&
        record.linuxTarget === (name === "linux" ? start.linuxTarget : undefined) &&
        (!acceptance || record.seccomp === undefined) &&
        record.exitCode === 0 && cleanAttempt(record) && millis(record.startedAt) >= previous &&
        same(record.before, start.source) && same(record.after, start.source),
      "阶段顺序、来源或结果异常",
    );
    requireCheck(
      same(record.tree, evidence(join(dir, name))) &&
        record.reportSha256 === sha256(Deno.readFileSync(reference(dir, record.report))),
      "本批次报告或日志已被更改",
    );
    if (acceptance) {
      const log = Deno.readTextFileSync(reference(dir, record.log));
      requireCheck(
        log.startsWith(logHeader(record, script, result.startSha256) + "\n") &&
          log.indexOf(acceptanceNotice) === log.lastIndexOf(acceptanceNotice),
        "人工验收阶段与原始启动日志不匹配",
      );
    } else if (name !== "linux") {
      // 旧三阶段日志没有固定第二行，只拒绝明确标为人工验收的主机日志。
      const second = Deno.readTextFileSync(reference(dir, record.log)).split("\n", 2)[1];
      requireCheck(!second?.startsWith(acceptanceNotice), "三阶段批次不能使用人工验收阶段日志");
    }
    previous = millis(record.finishedAt);
  }
  requireCheck(
    previous <= millis(result.finishedAt) && millis(result.finishedAt) <= Date.now(),
    "批次时间顺序异常",
  );
  requireCheck(same(start.source, snapshot()), "当前 HEAD、源码或运行时与原始批次不符");
}

// 新执行在每个子进程退出后立即检查。只读复核按同一顺序独立重算，每个候选每次只复算一次。
function review(file, result, plan) {
  checkBatch(file, result, plan);
  const dir = dirname(file);
  let build;
  for (const record of result.stages) {
    const actual = inspect(dir, record, result.before, build, result.seccomp, plan.acceptance);
    requireCheck(
      record.status === actual.status && same(record.tree, actual.tree) &&
        record.reportSha256 === actual.reportSha256 && same(record.build, actual.build),
      "本批次阶段、报告、构建或日志与复核结果不一致",
    );
    build = actual.build;
  }
}

async function validatePush(source) {
  requireCheck(!source.dirty, "预推需要干净的工作区和暂存区");
  requireCheck(
    !git("ls-files", "-v", "-z").split("\0").some((row) => /^[a-zS] /.test(row)),
    "预推不接受隐藏了本地变化的索引标记",
  );
  requireCheck(!Deno.stdin.isTerminal(), "须提供 Git 的预推引用列表");
  const rows = (await new Response(Deno.stdin.readable).text()).trim().split("\n");
  for (const line of rows) {
    const fields = line.split(" ");
    requireCheck(
      fields.length === 4 && fields[0] && fields[1] === source.commit && fields[2] &&
        /^[a-f0-9]{40}$/.test(fields[3]),
      "仅允许预检当前 HEAD，引用缺失、删除或其他提交均已拦截",
    );
  }
}

function reason(error) {
  if (error instanceof Rejected) return error.message;
  if (error instanceof Deno.errors.AlreadyExists) return "拒绝覆盖已有批次或证据";
  if (error instanceof Deno.errors.NotFound) return "缺少报告、阶段日志、运行时样本或命令";
  if (error instanceof SyntaxError) return "报告 JSON 格式无效";
  return "运行、证据结构或文件访问异常";
}

async function run(file, plan) {
  const { acceptance, commands, hook } = plan;
  const dir = dirname(file);
  Deno.mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  // 使用操作系统自动释放的排他锁，中断后不会让后续执行永远被旧文件挡住。
  using lock = Deno.openSync(join(base, ".preflight.lock"), {
    read: true,
    write: true,
    create: true,
    mode: 0o600,
  });
  requireCheck(lock.tryLockSync(true), "已有统一检查正在运行");
  Deno.mkdirSync(dir, { mode: 0o700 });
  const requested = acceptance ? null : Deno.env.get(targetVariable) ?? defaultTarget;
  const linuxTarget = [defaultTarget, armTarget].includes(requested) ? requested : null;
  const result = {
    mode: acceptance ? acceptanceMode : hook ? "pre-push" : "manual",
    linuxTarget,
    seccomp: acceptance ? null : Deno.env.has(seccompVariable) ? browserDigest : "docker-default",
    commit: commit(),
    status: "failed",
    startedAt: now(),
    stages: [],
  };
  console.log(`本批次报告 ${relative(root, file)}`);
  if (acceptance) console.log(acceptanceNotice);
  try {
    const source = result.before = snapshot();
    requireCheck(source.commit === result.commit, "启动期间 HEAD 发生变化");
    result.startSha256 = freshJson(join(dir, "start.json"), {
      mode: result.mode,
      linuxTarget,
      seccomp: result.seccomp,
      commit: result.commit,
      startedAt: result.startedAt,
      source,
    });
    requireCheck(acceptance || linuxTarget, "未知的 Linux 目标，禁止自动降级");
    requireCheck(
      !hook || linuxTarget === defaultTarget,
      "预推必须完整执行默认 amd64 与 CFT 152 检查",
    );
    requireCheck(
      linuxTarget !== armTarget || Deno.build.arch === "aarch64",
      "原生 ARM64 对照只接受 ARM64 宿主",
    );
    if (hook) await validatePush(source);
    const executable = Deno.env.get("PUPPETEER_EXECUTABLE_PATH");
    requireCheck(
      executable && isAbsolute(executable) && Deno.statSync(executable).isFile,
      "请显式提供 PUPPETEER_EXECUTABLE_PATH，指向本机 CFT 的绝对路径",
    );
    requireCheck(
      commands.every(([, script]) => Deno.lstatSync(script).isFile),
      acceptance ? "必须提供两份主机验证脚本" : "必须提供三份本地验证脚本",
    );
    let build;
    for (const [name, script] of commands) {
      const before = snapshot();
      requireCheck(same(before, source), "阶段启动前 HEAD 或源码已变化");
      const record = {
        ...stagePaths(name),
        status: "failed",
        before,
        startedAt: now(),
        exitCode: null,
      };
      if (name === "linux") record.linuxTarget = linuxTarget;
      result.stages.push(record);
      console.log(`开始 ${name}，日志 ${record.log}`);
      const start = performance.now();
      try {
        try {
          await execute(dir, record, script, acceptance ? result.startSha256 : null);
        } finally {
          record.finishedAt = now();
          record.durationMs = Math.round(performance.now() - start);
          record.after = snapshot();
        }
        requireCheck(record.exitCode === 0, "子进程退出码非零，详见本阶段日志");
        requireCheck(same(source, record.after), "阶段运行期间提交或源码发生变化");
        Object.assign(record, inspect(dir, record, source, build, result.seccomp, acceptance));
        build = record.build;
        console.log(`${name} ${record.status}，耗时 ${record.durationMs} 毫秒`);
      } catch (error) {
        record.error = reason(error);
        throw error;
      }
    }
    result.status = resultStatus(result.stages);
  } catch (error) {
    result.error = reason(error);
  }
  try {
    result.after = snapshot();
    result.finishedAt = now();
    if (!result.error) checkBatch(file, result, plan);
  } catch (error) {
    result.status = "failed";
    result.error = reason(error);
    result.finishedAt = now();
  }
  freshJson(file, result);
  requireCheck(result.status !== "failed", result.error);
  return result;
}

async function main(args) {
  const [action, file, flag] = args;
  const hook = flag === "--pre-push";
  const acceptance = flag === "--manual-acceptance";
  requireCheck(
    ["--report", "--review"].includes(action) &&
      (args.length === 2 || (args.length === 3 && (acceptance || (action === "--report" && hook)))),
    "参数应为 --report 或 --review 后接报告绝对路径，人工验收须在末尾单独加 --manual-acceptance",
  );
  if (acceptance) {
    requireCheck(
      !Deno.env.has(targetVariable) && !Deno.env.has(seccompVariable),
      "人工验收不接受显式 Linux 目标或 seccomp 配置",
    );
  }
  // 只由本次入口选择范围，复核不能按报告内容或已完成阶段自动降级。
  const plan = { acceptance, hook, commands: acceptance ? hostCommands : fullCommands };
  checkLocation(file);
  let result;
  if (action === "--review") {
    result = readJson(file);
    review(file, result, plan);
    console.log("只读复核完成，未执行预推检查。");
    if (acceptance) console.log(acceptanceNotice);
  } else {
    result = await run(file, plan);
  }
  if (!acceptance) {
    console.log(
      result.linuxTarget === armTarget
        ? "native-arm64-153 仅作额外原生对照，默认 amd64 检查仍须单独执行。"
        : "ci-amd64-152 默认 Linux 预检。",
    );
  }
  console.log(
    result.status === "partial"
      ? "partial，仅完成无头范围，14 项有头检查按原规则跳过。"
      : "passed，三个阶段均已完成。",
  );
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error("统一检查已拦截，" + reason(error));
    Deno.exitCode = 1;
  }
}
