# Linux 预检

从仓库根目录运行。默认目标与[远端工作流](../../.github/workflows/verify.yml)使用同版 Deno 和
Chrome for Testing。需要有标签的完整 Git 历史、Deno 2.9.5、可信的已预热项目依赖缓存、
Python 3.9 以上、Bash 和使用本地 Unix 套接字的 Docker 引擎。

## 准备镜像

下列命令为新目录准备默认的 Linux amd64 镜像。若已有同名镜像，先核对来源。
构建上下文仅含指定的公开原件及锁定依赖。保持仓库、个人缓存和浏览器配置在上下文外。

```sh
set -eu
base="$PWD/local-development/tracking/preflight"
mkdir -p "$base/linux"
tools=$(mktemp -d "$base/linux/build.XXXXXXXX")
mkdir "$tools/assets"
deno_zip=deno-x86_64-unknown-linux-gnu.zip
deno_base=https://github.com/denoland/deno/releases/download/v2.9.5
chrome_base=https://storage.googleapis.com/chrome-for-testing-public/152.0.7977.64/linux64
curl -fsSL "$deno_base/$deno_zip" -o "$tools/assets/$deno_zip"
curl -fsSL "$deno_base/$deno_zip.sha256sum" -o "$tools/assets/$deno_zip.sha256sum"
curl -fsSL "$chrome_base/chrome-linux64.zip" -o "$tools/assets/chrome-linux64.zip"
curl -fsSL https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.28.2.tgz -o "$tools/esbuild.tgz"
BROWSER_TOOLBOX_CI_LINUX_TARGET=ci-amd64-152 \
  bash scripts/ci/ci_linux/image-cache.sh "$tools/assets/deno-cache" "$tools/esbuild.tgz"
docker build --platform linux/amd64 -f scripts/ci/ci_linux/Dockerfile \
  -t browser-toolbox-ci:ubuntu26.04-amd64 "$tools/assets"
```

[预热脚本](image-cache.sh)对照锁文件检查依赖，并离线解析项目入口。
[Dockerfile](Dockerfile)核对平台、版本和压缩包摘要。构建过程中需要访问 Ubuntu 软件源。
验证容器以普通用户运行，只读挂载本次源码快照和 Git 对象，外网关闭。

amd64 镜像另从同一 Ubuntu 软件源安装 `libarchive-tools`。Apple Silicon 转译时，
GNU tar 可能无法创建 Git 归档中的嵌套目录。仅在检测到转译的 amd64 容器内，
验证程序将 `/opt/translated-bin` 放在 `PATH` 首位，用 bsdtar 解开相同的冻结归档。
原生 amd64 和 ARM64 继续用 GNU tar。报告中的 `platform.translated` 和 `environment.tar`
分别记录是否转译和实际解包工具版本。转译时的浏览器进程兼容性和耗时应单独分析。

## 启动检查

默认使用容器引擎的安全策略。若它限制浏览器创建用户命名空间，可先审阅
[策略生成器](prepare_seccomp.js)再执行下列可选步骤。它对固定的 Moby 原件及输出分别校验摘要，
仅为本次容器添加 `clone`、`setns`、`unshare` 和 `chroot` 规则。最后一项用于 Chrome
在自己的用户命名空间内建立沙箱。仍使用普通用户、禁止提权并丢弃容器的全部额外能力。
已有同版策略时只需设置最后一个环境变量。旧策略或其他内容的摘要不匹配时，先将原件留存再重新生成。

```sh
policy="$PWD/local-development/tracking/preflight/linux/policy"
mkdir -p "$policy"
blob=9c0fcd1c2ab524e1044af172b003b8b5563388f5
curl -fsSL -H 'Accept: application/vnd.github.raw+json' \
  "https://api.github.com/repos/moby/profiles/git/blobs/$blob" -o "$policy/moby-upstream.json"
deno run --no-config --deny-net --allow-read --allow-write scripts/ci/ci_linux/prepare_seccomp.js \
  "$policy/moby-upstream.json" "$policy/moby-browser.json"
export BROWSER_TOOLBOX_CI_SECCOMP_PROFILE="$policy/moby-browser.json"
```

先用独立的探针检查平台、Git 历史、Xvfb 和划词窗口初值。探针使用项目已有的无头启动器，
仅验证该入口。正式检查还会运行采用默认浏览器沙箱的适配测试。
在 Apple Silicon 上经 Rosetta 运行 amd64 浏览器时，Chrome 可能报告缺少 Seccomp-BPF
支持。即使通过窗口探针，也只能在上述隔离环境中使用项目的合成数据。不要接入个人浏览器数据、
外部站点或未核实的代码。原生环境和远端 CI 仍要分别验证。

```sh
out="$PWD/local-development/tracking/preflight/linux"
deno run --frozen -A scripts/ci/ci_linux.js --probe-only --report "$out/probe-01.json"
deno run --frozen -A scripts/ci/ci_linux.js --report "$out/verify-01.json"
```

每次使用新报告名。只有[提交前完整检查](../../CONTRIBUTING.md#提交前完整检查)才同时核对本机、
三轮稳定性和 Linux 的同批次证据。单独的 Linux 报告只用于诊断。

## ARM64 对照

Apple Silicon 的 amd64 转译会影响子进程、系统调用和耗时。原生 ARM64 补充检查需要另建工具目录，
使用下表的文件与镜像。将预热和运行命令的环境变量设为
`BROWSER_TOOLBOX_CI_LINUX_TARGET=native-arm64-153`，构建时使用 `--platform linux/arm64`。
默认目标不会自动切换。原生补充对照使用不同架构和浏览器版本，无法用于预推放行。

| 项目 | ARM64 补充对照 |
| --- | --- |
| Deno | [2.9.5](https://github.com/denoland/deno/releases/download/v2.9.5/deno-aarch64-unknown-linux-gnu.zip) 和[同名摘要](https://github.com/denoland/deno/releases/download/v2.9.5/deno-aarch64-unknown-linux-gnu.zip.sha256sum) |
| Chrome for Testing | [153.0.8010.52](https://storage.googleapis.com/chrome-for-testing-public/153.0.8010.52/linux-arm64/chrome-linux-arm64.zip) |
| esbuild | [linux-arm64 0.28.2](https://registry.npmjs.org/@esbuild/linux-arm64/-/linux-arm64-0.28.2.tgz) |
| 本机镜像名 | `browser-toolbox-ci:ubuntu26.04-arm64-153` |
