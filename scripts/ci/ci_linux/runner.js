// SPDX-License-Identifier: GPL-3.0-or-later
// 由 ci_linux.js 在一次性容器的可写副本中启动。标准输出传回证据，不挂载宿主输出目录。
import { createHmac, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { privateField, redact } from "../ci_preflight.js";
import { buildArtifacts, commandOutput } from "../../release/release_artifacts.js";
import { startIsolatedBrowser } from "../../../tests/e2e/helpers/tab_full_text_test_helpers.js";

export const eventPrefix = "BROWSER_TOOLBOX_CI_LINUX ";
// 目标、镜像和 CFT 只能成组选择。ARM64 是独立原生对照，不能替代默认 amd64 预检。
export function targetFor(name = "ci-amd64-152") {
  if (name === "ci-amd64-152") {
    return {
      name,
      platform: "linux/amd64",
      arch: "x86_64",
      image: "browser-toolbox-ci:ubuntu26.04-amd64",
      chrome: "Google Chrome for Testing 152.0.7977.64",
    };
  }
  if (name === "native-arm64-153") {
    return {
      name,
      platform: "linux/arm64",
      arch: "aarch64",
      image: "browser-toolbox-ci:ubuntu26.04-arm64-153",
      chrome: "Google Chrome for Testing 153.0.8010.52",
    };
  }
  throw new Error("BROWSER_TOOLBOX_CI_LINUX_TARGET 只支持 ci-amd64-152 或 native-arm64-153");
}

function emit(kind, data) {
  console.log("\n" + eventPrefix + JSON.stringify({ kind, data }));
}

export function readDisplay(info) {
  const dimensions = /^\s*dimensions:\s*(\d+)x(\d+) pixels/m.exec(info);
  const depth = /^\s*depth of root window:\s*(\d+) planes/m.exec(info);
  if (!dimensions || !depth) throw new Error("无法读取 Xvfb 屏幕尺寸与色深");
  return `${dimensions[1]}x${dimensions[2]}x${depth[1]}`;
}

export function checkEnvironment(env, linuxTarget) {
  const target = targetFor(linuxTarget);
  if (
    env?.os !== "ubuntu" || env.release !== "26.04" || env.arch !== target.arch ||
    env.kernelArch !== target.arch || env.linuxTarget !== target.name ||
    env.deno !== "2.9.5" || env.chrome !== target.chrome ||
    env.display !== "1920x1080x24"
  ) throw new Error("Linux 预检环境与所选平台、版本或屏幕配置不符");
}

// 只在转译容器的进程树内替换归档工具。启动时确认实现，解包失败时不切换工具重试。
export async function selectTar(linuxTarget, env, run) {
  const translated = env.get("BROWSER_TOOLBOX_CI_TRANSLATED_AMD64") === "true";
  if (translated) {
    if (linuxTarget !== "ci-amd64-152") throw new Error("转译归档工具仅适用于 amd64 目标");
    env.set("PATH", "/opt/translated-bin:" + env.get("PATH"));
  }
  const line = (await run("tar", ["--version"])).split(/\r?\n/, 1)[0].trim();
  if (!(translated ? /^bsdtar \d/ : /^tar \(GNU tar\) \d/).test(line)) {
    throw new Error(`归档工具不符，预期 ${translated ? "bsdtar" : "GNU tar"}`);
  }
  return line;
}

async function inspectEnvironment(linuxTarget) {
  const release = await Deno.readTextFile("/etc/os-release");
  const chrome = Deno.env.get("PUPPETEER_EXECUTABLE_PATH");
  if (!chrome?.startsWith("/")) throw new Error("未指定镜像内的 Chrome for Testing");
  const env = {
    linuxTarget: Deno.env.get("BROWSER_TOOLBOX_CI_LINUX_TARGET"),
    os: /^ID="?([^"\n]+)/m.exec(release)?.[1],
    release: /^VERSION_ID="?([^"\n]+)/m.exec(release)?.[1],
    arch: Deno.build.arch,
    kernelArch: (await commandOutput("uname", ["-m"])).trim(),
    deno: Deno.version.deno,
    tar: await selectTar(linuxTarget, Deno.env, commandOutput),
    chrome: (await commandOutput(chrome, ["--version"])).trim(),
    display: readDisplay(await commandOutput("xdpyinfo", [])),
  };
  emit("environment", env);
  checkEnvironment(env, linuxTarget);
}

async function restoreHistory(commit) {
  // 空仓库只接收本次 bundle 的两个引用，不创建远端，也不从 HEAD 检出已经删除的文件。
  const git = async (...args) => (await commandOutput("git", args)).trim();
  await git("init", "--quiet", "--initial-branch=ci-linux");
  const heads = await git("bundle", "unbundle", "/snapshot/history.bundle");
  const tag = /^([0-9a-f]{40}) refs\/tags\/v0\.1\.16$/m.exec(heads)?.[1];
  if (!tag || !heads.split("\n").includes(commit + " HEAD")) throw new Error("Git 快照引用不符");
  await git("update-ref", "HEAD", commit);
  await git("update-ref", "refs/tags/v0.1.16", tag);
  await git("read-tree", "HEAD");
  const { baselineCommit } = JSON.parse(
    await Deno.readTextFile("tests/fixtures/runtime_compat_contracts.json"),
  );
  if (!/^[a-f0-9]{40}$/.test(baselineCommit)) throw new Error("冻结提交格式错误");
  const history = {};
  for (const ref of ["HEAD", baselineCommit, "0603cf00", "v0.1.16"]) {
    history[ref] = await git("rev-parse", "--verify", ref + "^{commit}");
  }
  if (history.HEAD !== commit || history[baselineCommit] !== baselineCommit) {
    throw new Error("冻结对照或提交身份不符");
  }
  emit("history", history);
}

// 只记录首次结果，严禁调用修复窗口的辅助函数或通过再次采样改变断言结论。
export function checkGeometry(box) {
  if (!(box.outerWidth >= box.innerWidth && box.outerHeight >= box.innerHeight)) {
    throw new Error("无头窗口实际大小不足以容纳测试视口");
  }
  if (box.innerWidth !== 1280 || box.innerHeight !== 900) throw new Error("测试视口尺寸不符");
}

async function probe() {
  const output = await Deno.makeTempDir();
  await buildArtifacts({ output });
  Deno.env.set("BROWSER_TOOLBOX_E2E_EXTENSION_PATH", output + "/browser-toolbox");
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () =>
      new Response("<!doctype html><p>1767225600</p>", {
        headers: { "content-type": "text/html", "cache-control": "no-store" },
      }),
  );
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let session;
  try {
    // 沿用独立无头 CFT、1440×1100 启动参数和首次安装引导清理，重放控制页和来源页的顺序。
    session = await startIsolatedBrowser(server.addr.port);
    const timingMs = { launch: elapsed() };
    const { browser } = session;
    const service = await browser.waitForTarget((target) =>
      target.type() === "service_worker" && target.url().endsWith("/background_scripts/main.js")
    );
    const control = await browser.newPage();
    await control.goto(new URL("/pages/action.html", service.url()).href);
    timingMs.control = elapsed();
    const source = await browser.newPage();
    timingMs.source = elapsed();
    await source.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    timingMs.viewport = elapsed();
    await source.bringToFront();
    timingMs.foreground = elapsed();
    await source.goto(`http://127.0.0.1:${server.addr.port}/source`);
    timingMs.loaded = elapsed();
    const box = await source.evaluate(() => ({
      outerWidth,
      outerHeight,
      innerWidth,
      innerHeight,
      screenWidth: screen.width,
      screenHeight: screen.height,
      deviceScaleFactor: devicePixelRatio,
    }));
    timingMs.sample = elapsed();
    emit("geometry", { box, timingMs });
    checkGeometry(box);
  } finally {
    await server.shutdown();
    await session?.close();
  }
}

export function verifyCommandOptions(file) {
  return {
    args: ["run", "--frozen", "-A", "scripts/ci/verify.js", "--report", file],
    // 仅在正式验证子进程禁用 CDP 重试，保留容器的无头、Xvfb 和缓存环境。
    env: { BROWSER_TOOLBOX_VERIFY_NO_RETRY: "true" },
    stdout: "inherit",
    stderr: "inherit",
  };
}

async function verify(dir) {
  const options = verifyCommandOptions(dir + "/verify.json");
  const result = await new Deno.Command(Deno.execPath(), options).spawn().status;
  if (!result.success) throw new Error(`verify.js 退出码 ${result.code}`);
}

const reportName = /^verify(?:-[a-z0-9-]+)?\.json$/;
const runtimeDir = /^browser-toolbox-runtime-[a-f0-9]+$/;
const sampleName = /^(?:baseline-[1-9]-[1-9]-[1-3]|plan-[1-9]-runtime(?:-retry)?)\.json$/;

// 采集结束即丢弃本轮密钥。按原路径而非报告序号生成标识，复用同一 profile 时仍能被复核发现。
function evidenceReviver(dir) {
  const secret = randomBytes(32);
  const prefix = posix.resolve(dir) + "/";
  return (key, value) => {
    if (/^(?:profile|extensionPath|\w+CompatPath)$/i.test(key)) {
      if (typeof value !== "string" || !posix.isAbsolute(value) || /[\\\0\r\n]/.test(value)) {
        return undefined;
      }
      const path = posix.resolve(value);
      if (path === "/") return undefined;
      const kind = /^profile$/i.test(key) ? "profiles" : "builds";
      const id = createHmac("sha256", secret).update(kind + "\0" + path).digest("hex");
      return `/isolated/${kind}/${id}`;
    }
    if (privateField.test(key) || /^(?:fixtureUrl|browserUrl)$/i.test(key)) return undefined;
    if (typeof value !== "string") return value;
    // 只有本轮已知格式的报告可变成相对引用，其他本机文件名不能流入容器输出。
    if (value.startsWith(prefix)) {
      const relative = value.slice(prefix.length);
      const parts = relative.split("/");
      if (
        reportName.test(relative) ||
        (parts.length === 2 && runtimeDir.test(parts[0]) && sampleName.test(parts[1]))
      ) {
        return relative;
      }
    }
    // 提示专项中的三种合成页面路由用于区分主文档、同源和跨源子框架。
    if (posix.isAbsolute(value) && !["/fixture", "/child", "/cross"].includes(value)) {
      return "[本机路径]";
    }
    return redact(value);
  };
}

// 保留本轮已落盘的失败证据。某个文件不完整时继续采集其他文件，最后以失败退出。
export async function collectEvidence(dir, publish = emit) {
  const files = [];
  const revive = evidenceReviver(dir);
  for await (const folder of Deno.readDir(dir)) {
    if (folder.isFile && reportName.test(folder.name)) {
      files.push(folder.name);
    }
    if (!folder.isDirectory || !runtimeDir.test(folder.name)) continue;
    const directory = dir + "/" + folder.name;
    for await (const entry of Deno.readDir(directory)) {
      if (!entry.isFile || !sampleName.test(entry.name)) continue;
      files.push(folder.name + "/" + entry.name);
    }
  }
  const invalid = [];
  for (const file of files) {
    try {
      const text = await Deno.readTextFile(dir + "/" + file);
      const data = JSON.parse(text, revive);
      publish("evidence", { file, data });
    } catch {
      invalid.push(file);
    }
  }
  if (invalid.length) throw new Error("无法回收完整报告 " + invalid.join("、"));
  if (!files.includes("verify.json")) throw new Error("verify.js 未生成主报告");
}

if (import.meta.main) {
  const [linuxTarget, commit, mode, reports, operation] = Deno.args;
  const collect = mode === "verify" && operation === "--collect";
  if (
    Deno.args.length !== (collect ? 5 : 4) || Deno.build.os !== "linux" || Deno.uid() === 0 ||
    !/^\/tmp\/ci-reports\.[a-zA-Z0-9]{8}$/.test(reports) ||
    !(await Deno.lstat(reports)).isDirectory ||
    !Deno.cwd().startsWith("/tmp/") ||
    Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") !== "true" ||
    Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL") ||
    Deno.env.get("BROWSER_TOOLBOX_ALLOW_HEADED_TESTS") !== "false" ||
    !/^[a-f0-9]{40}$/.test(commit) || !["probe", "verify"].includes(mode) ||
    !(await Deno.stat("/snapshot/history.bundle")).isFile
  ) throw new Error("仅允许从 Linux 预检入口启动一次性非特权无头环境");
  if (collect) {
    // 验证进程正常退出或遭到外层终止后，统一使用一次性的同一把匿名密钥采集。
    await collectEvidence(reports);
  } else {
    await inspectEnvironment(linuxTarget);
    await restoreHistory(commit);
    if (mode === "probe") await probe();
    else await verify(reports);
  }
}
