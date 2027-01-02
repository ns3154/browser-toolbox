// 审计技术标识迁移边界：旧标识只能出现在兼容迁移、兼容 fixture/测试和历史记录中。
import { isSourceFile } from "./release_artifacts.js";

const LEGACY_MARKERS = Object.freeze([
  /openkeymouse/i,
  /open-key-mouse/i,
  /open_key_mouse/i,
]);

const ALLOWED_FILES = new Set([
  "lib/browser_toolbox/settings/settings_migrations.js",
  "lib/browser_toolbox/settings/settings_storage.js",
  "background_scripts/browser_toolbox/settings/configuration_writer.js",
  "tests/unit_tests/browser_toolbox/settings/configuration_writer_test.js",
  "lib/browser_toolbox/settings/settings_validator.js",
  "scripts/release/audit_technical_rename.js",
  "tests/e2e/core/e2e_browser_toolbox.js",
  "tests/unit_tests/browser_toolbox/settings/i18n_test.js",
  "tests/unit_tests/browser_toolbox/settings/settings_application_service_test.js",
  "tests/unit_tests/browser_toolbox/settings/settings_migrations_test.js",
  "tests/unit_tests/browser_toolbox/settings/settings_repository_test.js",
  "tests/unit_tests/browser_toolbox/settings/settings_storage_test.js",
  "tests/fixtures/runtime_compat_contracts.json",
]);

function isAllowed(file) {
  return ALLOWED_FILES.has(file);
}

async function collectFiles(directory, result = []) {
  for await (const entry of Deno.readDir(directory)) {
    const path = directory === "." ? entry.name : `${directory}/${entry.name}`;
    if (!isSourceFile(path)) continue;
    if (entry.isDirectory) await collectFiles(path, result);
    else if (entry.isFile) result.push(path);
  }
  return result;
}

const findings = [];
for (const file of await collectFiles(".")) {
  if (isAllowed(file)) continue;
  const lines = (await Deno.readTextFile(file)).split("\n");
  lines.forEach((line, index) => {
    if (LEGACY_MARKERS.some((marker) => marker.test(line))) {
      findings.push(`${file}:${index + 1}`);
    }
  });
}

if (findings.length > 0) {
  console.error("技术标识审计失败：旧 OpenKeyMouse 标识出现在非兼容或非历史文件中：");
  console.error(findings.join("\n"));
  Deno.exit(1);
}

console.log("技术标识审计通过：旧标识仅存在于兼容层、兼容 fixture/测试和历史记录。");
