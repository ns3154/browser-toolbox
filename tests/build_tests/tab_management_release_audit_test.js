// SPDX-License-Identifier: GPL-3.0-or-later
// 静态验证标签管理新增文件的审计覆盖和发布候选，不生成构建产物。
import assert from "node:assert/strict";
import { auditNetworkLines, collectNetworkFiles } from "../../scripts/release/audit_network_usage.js";
import { isRuntimeFile, isSourceFile } from "../../scripts/release/release_artifacts.js";

const newFiles = [
  "background_scripts/browser_toolbox/page_actions/link_share.js",
  "background_scripts/browser_toolbox/tabs/tab_list_origin.js",
  "lib/browser_toolbox/links/link_preferences.js",
  "lib/browser_toolbox/links/smart_links.js",
  "pages/popup/action_links.js",
  "pages/popup/link_copy.css",
  "pages/popup/link_copy.js",
  "pages/popup/link_share.css",
  "pages/link_share.html",
  "pages/popup/link_share.js",
  "pages/tab_list/model.js",
];

Deno.test("标签管理新增文件实际进入网络审计，新增调用仍被拦截", async () => {
  const collected = await collectNetworkFiles();
  const requests = [
    'fetch("/unexpected")',
    "new XMLHttpRequest()",
    'new WebSocket("wss://unexpected.invalid")',
    'new EventSource("/unexpected")',
    'navigator.sendBeacon("/unexpected")',
    'importScripts("/unexpected.js")',
    'const address = "https://unexpected.invalid/";',
  ];
  for (const file of newFiles) {
    assert.equal(collected.filter((entry) => entry === file).length, 1, file);
    for (const request of requests) {
      assert.ok(auditNetworkLines(file, request).findings.length, `${file}: ${request}`);
    }
  }
});

Deno.test("菜单匹配和受限标题占位只放行指定文件中的完整行", async () => {
  const cases = [
    {
      file: "background_scripts/browser_toolbox/tools/tool_context_menu_manager.js",
      line: 'documentUrlPatterns: ["http://*/*", "https://*/*"] }));',
      changed: "https://unexpected.invalid/*",
      original: "https://*/*",
    },
    {
      file: "pages/tab_list/tab_list.js",
      line:
        'const checked = buildLinkOutput([{ title: tab.title, url: "https://restricted.invalid/" }], { format: "url", stripTracking: false, merge: false }).rows?.[0];',
      changed: "https://unexpected.invalid/",
      original: "https://restricted.invalid/",
    },
  ];
  for (const { file, line, original, changed } of cases) {
    const source = await Deno.readTextFile(file);
    assert.ok(source.split("\n").some((current) => current.trim() === line), file);
    assert.deepEqual(auditNetworkLines(file, line).findings, []);
    assert.ok(auditNetworkLines("pages/popup/action_links.js", line).findings.length);
    assert.ok(auditNetworkLines(file, line.replace(original, changed)).findings.length);
    assert.ok(auditNetworkLines(file, `${line} fetch("/unexpected");`).findings.length);
    assert.ok(auditNetworkLines(file, `${line}\nfetch("/unexpected");`).findings.length);
  }
});

Deno.test("权限审计实际扫描新增脚本和页面并拦截违规内容", async () => {
  const files = newFiles.filter((file) => file.endsWith(".js") || file.endsWith(".html"));
  // 子进程只在读取时注入模拟内容，不修改共享工作区的产品文件。
  const program = `
    const targets = new Set(${JSON.stringify(files)});
    const read = Deno.readTextFile;
    Deno.readTextFile = async (file, ...args) => {
      const text = await read(file, ...args);
      if (!targets.has(file)) return text;
      const dynamic = ["ev", "al(1)"].join("");
      const remote = ["<scr", "ipt src=", '"', "https:", "//unexpected.invalid/x.js", '"></scr', "ipt>"].join("");
      const inline = ["<scr", "ipt>void 0;</scr", "ipt>"].join("");
      return [text, dynamic, remote, inline].join("\\n");
    };
    await import("./scripts/release/audit_permissions.js");
  `;
  const result = await new Deno.Command(Deno.execPath(), {
    args: ["eval", "--frozen", "--cached-only", program],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stderr = new TextDecoder().decode(result.stderr);
  assert.equal(result.code, 1, stderr);
  for (const file of files) {
    assert.ok(stderr.includes(`发现禁止的动态代码执行: ${file}`), `${file}\n${stderr}`);
    assert.ok(stderr.includes(`发现远程脚本: ${file}`), `${file}\n${stderr}`);
    if (file.startsWith("pages/")) {
      assert.ok(stderr.includes(`扩展页面不得使用内联脚本: ${file}`), `${file}\n${stderr}`);
    }
  }
});

Deno.test("新增运行时文件属于发布候选且不依赖先暂存", async () => {
  const result = await new Deno.Command("git", {
    args: ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...newFiles],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
  const candidates = new Set(new TextDecoder().decode(result.stdout).split("\0").filter(Boolean));
  for (const file of newFiles) {
    const stat = await Deno.lstat(file);
    assert.ok(stat.isFile && !stat.isSymlink, file);
    assert.ok(candidates.has(file), `发布候选缺少 ${file}`);
    assert.ok(isSourceFile(file) && isRuntimeFile(file), `发布筛选排除了 ${file}`);
  }
});
