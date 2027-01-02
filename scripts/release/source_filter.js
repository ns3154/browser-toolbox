// SPDX-License-Identifier: GPL-3.0-or-later
// 源码与运行时归档共用的路径过滤规则（零外部依赖，供离线预检与打包脚本共用）。
const runtimeDirectories = new Set([
  "_locales",
  "background_scripts",
  "content_scripts",
  "icons",
  "lib",
  "pages",
  "vendor",
  "resources",
  "LICENSES",
]);
const runtimeRootFiles = new Set(["manifest.json", "LICENSE"]);
export const forbiddenDirectories = new Set([
  ".git",
  ".agents",
  ".codex",
  "dist",
  "node_modules",
  "local-development",
]);
export const secretFilePattern = /(?:^\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$)/i;
const privateNamePattern =
  /^(?:cookies(?:\.sqlite)?|login data|local state|history|profiles?\b.*|(?:secure )?preferences|DevToolsActivePort|credentials(?:\.json)?|auth\.json|id_(?:rsa|ed25519))$/i;

function isExcludedPath(parts) {
  return parts[0] === "graphify-out" || parts.at(-1) === "AGENTS.md" ||
    parts.some((part) => forbiddenDirectories.has(part) || part === ".DS_Store") ||
    secretFilePattern.test(parts.at(-1));
}

// 归档接收未跟踪源码。日志目录和 Deno 的 npm、远端缓存都可能出现在运行时目录下。
function isLogOrCache(file) {
  return /\.logs?(?:\/|$)/i.test(file) ||
    /(?:^|\/)(?:deno-cache|npm\/registry\.npmjs\.org|remote\/https?)(?:\/|$)/i.test(file);
}

// 工作台目前只交付模块和样式，用户导入的文档、截图及调试输出不得进入两种归档。
function isStudioData(file) {
  return file.startsWith("pages/tools/studio/") && !/\.(?:js|css)$/.test(file);
}

function isUnsafeInput(file, parts) {
  return /[\r\n\0\\]/.test(file) ||
    parts.some((part, index) =>
      !part || privateNamePattern.test(part) ||
      (part.startsWith(".") && !(index === 0 && (part === ".github" || file === ".gitignore")))
    );
}

export function isRuntimeFile(file) {
  if (isStudioData(file)) return false;
  const parts = file.split("/");
  if (isExcludedPath(parts) || isUnsafeInput(file, parts) || isLogOrCache(file)) return false;
  if (["reload.html", "reload.js"].includes(parts.at(-1))) return false;
  if (file.endsWith(".md")) return false;
  return runtimeRootFiles.has(file) || (parts.length > 1 && runtimeDirectories.has(parts[0]));
}

export function isSourceFile(file) {
  const parts = file.split("/");
  if (isExcludedPath(parts)) return false;
  // 在过滤日志和缓存前拒绝危险路径，保持 Linux 快照的报错语义，错误不回显路径。
  if (isUnsafeInput(file, parts)) {
    throw new Error("发布输入包含不安全路径、隐藏配置、疑似凭据或浏览器数据");
  }
  return !isLogOrCache(file) && !isStudioData(file);
}
