import * as path from "@std/path";
import {
  buildArtifacts,
  commandOutput,
  isRuntimeFile,
  isSourceFile,
} from "../../scripts/release_artifacts.js";

function assert(value, message) {
  if (!value) throw new Error(message);
}

const localFiles = [
  "AGENTS.md",
  "pages/AGENTS.md",
  ".agents/skills/graphify/SKILL.md",
  ".codex/hooks.json",
  "pages/.codex/example.json",
  ".github/.agents/local.md",
];

Deno.test("运行时和源码归档排除本机资料、凭据与开发脚本", () => {
  for (
    const file of [
      ...localFiles,
      "local-development/tracking/report.md",
      "graphify-out/graph.html",
      "lib/local-development/data.json",
      "dist/archive.zip",
      ".git/config",
      ".env",
      ".env.local",
      "secret.pem",
      "node_modules/pkg/index.js",
    ]
  ) {
    assert(!isSourceFile(file) && !isRuntimeFile(file), `敏感或本机文件未被排除：${file}`);
  }
  for (
    const file of [
      ".github/workflows/verify.yml",
      ".gitignore",
      "build_scripts/build.js",
      "pages/reload.html",
      "background_scripts/reload.js",
      "scripts/verify.js",
      "tests/test.js",
    ]
  ) {
    assert(isSourceFile(file) && !isRuntimeFile(file), `开发文件误入运行时包：${file}`);
  }
  for (
    const file of [
      "manifest.json",
      "LICENSE",
      "LICENSES/MIT-Vimium.txt",
      "vendor/yaml.js",
      "pages/tools/index.html",
      "pages/tools/markdown/attachments.js",
      "pages/tools/markdown/worker.js",
      "pages/tools/markdown/template_view.js",
      "content_scripts/browser_toolbox/markdown_reader.js",
      "background_scripts/browser_toolbox/markdown_jobs.js",
      "lib/graphify-out/runtime.js",
    ]
  ) {
    assert(isRuntimeFile(file), `运行时文件被误排除：${file}`);
  }
});

Deno.test("四种发布归档规范化 manifest、保留源码并能重复生成相同哈希", async () => {
  const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-build-test-" });
  const root = path.join(temporary, "source");
  try {
    const files = {
      "manifest.json":
        '{\n// 源码允许注释，商店包必须是标准 JSON\n"manifest_version":3,"version":"0.1.5","name":"__MSG_extensionName__","minimum_chrome_version":"117.0","permissions":["storage","favicon"],"background":{"service_worker":"background_scripts/main.js","type":"module"},"action":{"default_icon":"icons/icon.svg"},"web_accessible_resources":[{"resources":["pages/vomnibar_page.html","_favicon/*"],"matches":["<all_urls>"]}]}',
      "pages/vomnibar_page.html": '<!doctype html><img src="../icons/icon48.png" alt="">\n',
      "pages/tools/markdown/attachments.js": "// 合成附件模块",
      "pages/tools/markdown/worker.js": "// 合成转换 Worker",
      "pages/tools/markdown/templates.js": "// 合成模板契约",
      "pages/tools/markdown/template_view.js": "// 合成模板界面",
      "pages/tools/markdown/archive.js": "// 合成归档模块",
      "pages/tools/markdown_workspace.js": "// 合成工作台",
      "content_scripts/browser_toolbox/markdown_reader.js": "// 合成读取器",
      "content_scripts/browser_toolbox/markdown_images.js": "// 合成图片读取器",
      "background_scripts/browser_toolbox/markdown_capture.js": "// 合成授权模块",
      "background_scripts/browser_toolbox/markdown_jobs.js": "// 合成任务模块",
      "lib/browser_toolbox/tools/markdown_contract.js": "// 合成契约",
      "pages/tab_list.css": "/* 合成标签列表样式 */",
      "LICENSE": "GPL-3.0-or-later",
      "LICENSES/MIT-Vimium.txt": "MIT",
      "LICENSES/MIT-shoulda.txt": "MIT",
      "LICENSES/ISC-yaml.txt": "ISC",
      "background_scripts/main.js": "// 测试入口\n",
      "icons/icon.svg": "<svg/>",
      "icons/action_disabled.svg": "<svg/>",
      "icons/icon16.png": "测试图标",
      "icons/icon48.png": "页面使用的测试图标",
      "pages/reload.html": "开发页",
      "background_scripts/reload.js": "// 开发脚本\n",
      "build_scripts/build.js": "// 构建脚本\n",
      "README.md": "源码说明",
      ".github/workflows/verify.yml": "name: 验证",
      ".gitignore": "dist/",
      ...Object.fromEntries(localFiles.map((file) => [file, "本机协作资料"])),
      "local-development/secret-note.md": "禁止归档",
      "graphify-out/graph.html": "仅供本机使用的图谱预览",
      "node_modules/cache/data.txt": "禁止归档",
    };
    for (const [file, content] of Object.entries(files)) {
      await Deno.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await Deno.writeTextFile(path.join(root, file), content);
    }
    await commandOutput("git", ["init", "-q"], { cwd: root });
    // 合成仓库单独禁用全局忽略，防止本机排除规则掩盖归档过滤缺陷。
    await commandOutput("git", ["config", "core.excludesFile", path.join(root, ".gitignore")], {
      cwd: root,
    });
    await commandOutput("git", ["add", "."], { cwd: root });
    await commandOutput("git", [
      "-c",
      "user.name=构建测试",
      "-c",
      "user.email=build@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "构建测试输入",
    ], { cwd: root });
    const firstOutput = path.join(temporary, "first");
    const first = await buildArtifacts({ root, output: firstOutput });
    const second = await buildArtifacts({ root, output: path.join(temporary, "second") });
    assert(first.artifacts.length === 4, "应生成商店、开发、Firefox、源码四种产物");
    assert(
      JSON.stringify(first.artifacts) === JSON.stringify(second.artifacts),
      "相同工作区重复构建的哈希不一致",
    );
    for (const artifact of first.artifacts) {
      const zip = path.join(firstOutput, artifact.file);
      const entries = (await commandOutput("unzip", ["-Z1", zip])).split("\n");
      assert(!localFiles.some((file) => entries.includes(file)), "本机协作资料进入产物");
      assert(
        !entries.some((file) => /local-development|node_modules|^graphify-out\//.test(file)),
        "本机目录进入产物",
      );
      const manifestText = await commandOutput("unzip", ["-p", zip, "manifest.json"]);
      if (artifact.kind === "source") {
        assert(
          entries.includes(".github/workflows/verify.yml") && entries.includes(".gitignore"),
          "源码归档缺少仓库工作流或忽略规则",
        );
        assert(
          manifestText === files["manifest.json"] && entries.includes("README.md"),
          "源码归档应保留原始源码",
        );
      } else {
        const manifest = JSON.parse(manifestText);
        for (
          const file of Object.keys(files).filter((file) =>
            file.includes("markdown") || file === "pages/tab_list.css"
          )
        ) {
          assert(entries.includes(file), `运行时包缺少 Markdown 文件：${file}`);
        }
        assert(
          !(manifest.web_accessible_resources || []).some((entry) =>
            (entry.resources || []).some((resource) => resource.includes("markdown"))
          ),
          "Markdown 资源不能对网页公开",
        );
        assert(manifest.version === "0.1.5", "运行时版本不一致");
        assert(
          !entries.some((file) => file.includes("reload.") || file.startsWith("build_scripts/")),
          "开发脚本误入运行时产物",
        );
        if (artifact.kind === "chrome-canary") {
          assert(manifest.name === "Browser Toolbox Canary", "开发包名称错误");
        }
        if (artifact.kind === "firefox") {
          assert(entries.includes("icons/icon48.png"), "Firefox 归档缺少页面引用的图标");
          assert(
            !manifest.background.service_worker && manifest.background.scripts.length === 1,
            "Firefox manifest 未转换",
          );
          assert(
            manifest.browser_specific_settings?.gecko?.id === "browser-toolbox@ns3154.github.io",
            "Firefox manifest 未使用独立 Gecko ID",
          );
          const gecko = manifest.browser_specific_settings.gecko;
          assert(
            gecko.strict_min_version === "128.0" &&
              JSON.stringify(gecko.data_collection_permissions.required) === '["none"]',
            "Firefox 的最低版本须兼容零数据收集声明",
          );
          assert(
            manifest.minimum_chrome_version === undefined,
            "Firefox manifest 不应包含 minimum_chrome_version",
          );
          assert(
            !(manifest.web_accessible_resources || []).some((entry) =>
              (entry.resources || []).includes("_favicon/*")
            ),
            "Firefox manifest 不应包含 _favicon/*",
          );
        }
      }
    }
    const installedManifest = JSON.parse(
      await Deno.readTextFile(path.join(firstOutput, "browser-toolbox/manifest.json")),
    );
    assert(installedManifest.name === "__MSG_extensionName__", "可加载目录应保留正式 manifest");
  } finally {
    await Deno.remove(temporary, { recursive: true });
  }
});
