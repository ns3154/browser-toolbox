# 参与浏览器工具箱开发

## 问题反馈

请在[本项目 Issues](https://github.com/ns3154/browser-toolbox/issues)提交问题或功能建议。
复现步骤中写清扩展版本、浏览器与操作系统版本、实际结果和预期结果；截图或日志请先移除个人信息。
安全漏洞请按 [SECURITY.md](SECURITY.md) 中的方式反馈。

## 修改范围

- 保留 Vimium 键盘行为、网页原生输入、上游版权和 MIT 许可。全新功能遵循 GPL-3.0-or-later。
- 复用命令、设置和工具注册表。代码注释使用中文，修复缺陷时补可重复的测试。
- 不引入遥测或远程代码。权限、依赖和网络变更见[安全政策](SECURITY.md)。
- 公开文档描述现行行为和操作步骤。设计、对话、日志、截图与验收记录不得提交或打包。过程资料只保存在
  Git 忽略的 `local-development/`，不得包含凭证、个人浏览数据或真实浏览器配置。

## 本地准备

1. 安装 [Deno](https://deno.com/)。
2. 准备完整的 Google Chrome for Testing；可用下列命令安装测试浏览器：

   ```sh
   deno run -A npm:puppeteer browsers install chrome
   ```

3. 如自动发现的浏览器不完整或版本不合适，设置 `PUPPETEER_EXECUTABLE_PATH` 指向 Chrome for Testing
   的可执行文件。
4. 浏览器自动化使用独立 profile 和无头模式。不要连接日常浏览器、操作用户鼠标或抢占窗口焦点。

## 检查与测试

在项目根目录按改动范围选择检查，具体阶段见[验证脚本](scripts/ci/verify.js)。

| 目的                           | 命令                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| 单元与 DOM 测试                | `./make.js test`                                                                       |
| 构建归档测试                   | `deno test -A tests/build_tests/`                                                      |
| 基础检查，跳过浏览器端到端阶段 | `deno run -A scripts/ci/verify.js --skip-e2e`                                             |
| 统一验证                       | `./make.js verify`                                                                     |
| 统一验证并保存报告             | `deno run -A scripts/ci/verify.js --report local-development/tracking/verify-result.json` |
| 文件格式与空白                 | `deno fmt --check <文件路径>`、`git diff --check`                                      |

失败会返回非零退出码。只有跳过项、没有失败时报告为
`partial`，需列出未覆盖的内容。有头或原生焦点专项默认跳过，单独获得授权后才运行。正式键盘使用
`vimium-compat`，冻结的自研替换实验仅作隔离对照。

开发修改通过自动化后，将当前构建装入独立配置的有界面 Google Chrome for
Testing，留给用户人工验收。记录浏览器版本、加载目录、入口和结论。跨平台、读屏和登录态站点的结果分别记录。

### GitHub Actions 验证范围

每次推送到 `main` 或更新 PR 都运行全量单元、DOM、适配、构建归档、本地化、静态审计和基础性能检查。
浏览器 E2E 按[文件与测试的对应关系](scripts/ci/ci_scope.js)取并集。只改普通文档或单测时仍跑基础检查。
共享模块、清单、工作流、未知路径或无法可靠比较时，回退到全量无头验证，包含运行时对照和性能预算。

- `main` 从最近一次成功的同分支推送算起，覆盖中途被取消或失败的改动。PR 比较目标提交与实际检出的合并结果。
- 北京时间每天 03:23 检查默认分支。上次定时验证已完成且提交相同时跳过。手动运行默认全量，选择
  `auto` 时比较分支所选提交与第一父提交。推送 `v*` 标签始终全量。
- 在干净的检出目录可用 `deno run -A scripts/ci/verify.js --changed-since "$(git rev-parse HEAD^)"`
  复现单次提交的按需检查。默认的 `./make.js verify` 和完整预推仍跑全量。

**发版前**，在候选提交上手动运行“验证”，勾选 `store_package`。即使选择了 `auto`，也会强制执行
全量无头验证。只有通过全部必需阶段、且仅跳过规定的 14 个有界面专项，才可保存商店候选包。
核对随包 `verification.json` 的 `scope` 为 `full`、提交号及压缩包摘要后再创建标签、发布或送审。
按需验证和全量无头验证都可能显示 `partial`，前者不能用于发版。单独执行本地打包命令只生成构建产物。

### 提交前完整检查

准备带标签的完整 Git 历史、Deno 2.9.5、独立的 Chrome for Testing 及本机 Docker
引擎。按[镜像说明](scripts/ci/ci_linux/README.md)准备 Linux 镜像。从仓库根目录运行，每批使用新目录。

```sh
report="$PWD/local-development/tracking/preflight/run-$(date -u +%Y%m%dT%H%M%SZ)/preflight.json"
deno run --frozen -A scripts/ci/ci_preflight.js --report "$report"
deno run --frozen -A scripts/ci/ci_preflight.js --review "$report"
```

[统一入口](scripts/ci/ci_preflight.js)串行运行本机验证、[三轮稳定性专项](scripts/ci/ci_stability.js)和
[Linux 验证](scripts/ci/ci_linux.js)。稳定性专项覆盖划词、授权、搜索交接、全文搜索、搜索生命周期和提示聚焦。
完整检查禁用 CDP 自动重试。保留首次失败、冻结对照和 25% 性能门槛。运行中请勿修改源码或并行运行浏览器和性能测试。
`--review` 只复核该批次与当前源码。检查失败时保留原目录，修复后另开批次。

[预推示例](scripts/ci/ci-pre-push)供维护者主动接入现有 `pre-push` 流程。只允许当前工作区干净、
推送目标与本机 HEAD 一致时启动全新检查，失败返回非零。项目不会自动安装或覆盖 Git 钩子。

## 构建

`./make.js package` 调用 `deno run -A scripts/release/build_release.js --package`。产物版本来自
[manifest.json](manifest.json)。

| 产物                                                        | 用途                                 |
| ----------------------------------------------------------- | ------------------------------------ |
| `dist/browser-toolbox/`                                     | 在扩展管理页中“加载已解压的扩展程序” |
| `dist/chrome-store/browser-toolbox-chrome-store-<版本>.zip` | Chrome 和 Edge 商店包                |
| `dist/chrome-canary/browser-toolbox-canary-<版本>.zip`      | Chrome Canary 开发包                 |
| `dist/firefox/browser-toolbox-firefox-<版本>.zip`           | Firefox 包                           |
| `dist/browser-toolbox-source-<版本>.zip`                    | 源码包                               |
| `dist/artifacts.json`                                       | 产物校验报告                         |

`deno run -A scripts/release/build_release.js` 默认只执行静态发布检查。构建成功或生成 Firefox 包，
均不代表浏览器兼容性、人工验收或商店审核已通过；提交发布前须查看完整检查结果和实际验收记录。

## 提交说明

Git 提交的标题和正文一律使用英文。PR
请提交到本项目，写明问题、行为变化、复现方法、实际结果和未验证范围。不要提交测试缓存。

## 版本发布

发版前核对 Vimium
的[正式标签](https://github.com/philc/vimium/tags)和[更新日志](https://github.com/philc/vimium/blob/master/CHANGELOG.md)。
由维护者逐项决定是否采纳，记录所查标签和结论。引入改动时回归默认键位、自定义映射和受影响的入口。

人工验收确认后，从同一发布提交构建[商店安装包](#构建)，为该提交创建 `v<版本号>` 标签和 GitHub
Release。标签注释和 Release 说明先写英文，再附中文。

同一版本分别上传到 Chrome 应用商店、Microsoft Edge 加载项和 Firefox 附加组件商店（AMO）并提交审核。
逐店记录上传、送审和公开上架状态。一家受阻时记录原因和待办，继续处理其他商店。
