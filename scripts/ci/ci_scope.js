// SPDX-License-Identifier: GPL-3.0-or-later
// 只对已知业务入口缩小范围。公共依赖、未知路径、无可靠差异均回退全量。
const tools = ["quick_tools", "local_tools"];
// 标签列表同时承载批量导出、全文搜索跳转及工具箱入口。
const tabs = [
  "tab_management",
  "tab_organization",
  "markdown",
  "markdown_editor",
  "tab_full_text_search",
  "smart_selection_handoff",
  "quick_tools",
  "browser_toolbox",
];
const markdown = ["markdown", "markdown_editor", "markdown_templates", "markdown_archive"];
const markdownFlows = [
  "studio",
  ...markdown,
  "quick_tools",
  "tab_management",
  "tab_full_text_draft",
  "tab_full_text_search",
  "smart_selection_handoff",
  "selection_clips",
];
const selection = [
  "studio",
  ...markdown,
  "tab_management",
  "quick_tools",
  "smart_selection",
  "smart_selection_upgrade",
  "smart_selection_guards",
  "smart_selection_fidelity",
  "smart_selection_lifecycle",
  "smart_selection_handoff",
  "selection_clips",
  "tab_full_text_search",
  "tab_full_text_lifecycle",
  "tab_full_text_draft",
  "tab_full_text_performance",
];
const mouse = [
  "browser_toolbox",
  "super_drag_resize",
  "super_drag_image_pan",
  "super_drag_feedback",
];
const rules = [
  // 单个工具也可能是联动的上游或下游。共享加载、设置和路由仍回退全量。
  [/^pages\/tools\/studio\/(?!shared\/|catalog\/)[a-z][a-z0-9_]*\//, [
    "studio",
    "quick_tools",
    "local_tools",
    "page_actions",
    "command_runtime",
    "browser_toolbox",
    ...markdown,
  ]],
  [/^tests\/e2e\/studio\//, ["studio"]],
  [/^pages\/tools\/json_.*\.js$/, [...tools, "studio"]],
  [/^pages\/tools\/table_.*\.js$/, ["quick_tools", "studio"]],
  [/^pages\/tools\/(?:qr_|json_)|^vendor\/qr\//, tools],
  [/^pages\/tools\/(?:codec_|diff_|generator_|properties_yaml_|table_|time_)/, ["quick_tools"]],
  [/^pages\/tools\/markdown[\/_]/, markdownFlows],
  [/^(?:background_scripts|content_scripts)\/browser_toolbox\/markdown\//, markdownFlows],
  [/^lib\/browser_toolbox\/tools\/markdown_/, markdownFlows],
  [/^pages\/(?:tab_list[.\/]|popup\/link_(?:copy|share)\.)/, tabs],
  [/^background_scripts\/browser_toolbox\/(?:tabs\/(?:tab_batch[._]|tab_list_origin\.)|page_actions\/link_share\.)/, tabs],
  [/^pages\/(?:smart_selection_page\.|smart_selection\/|tab_full_text_search[.\/])/, selection],
  [
    /^(?:background_scripts|content_scripts)\/browser_toolbox\/(?:smart_selection\/|tabs\/tab_full_text_)/,
    selection,
  ],
  [/^lib\/browser_toolbox\/tools\/(?:smart_selection|selection_quote)\./, selection],
  [/^(?:background_scripts|content_scripts)\/browser_toolbox\/page_actions\/page_actions\./, [
    "page_actions",
    "studio",
    "quick_tools",
  ]],
  [/^content_scripts\/mouse\//, mouse],
  [/^background_scripts\/browser_toolbox\/compat\/gesture_frame_coordinator\./, mouse],
  [/^lib\/browser_toolbox\/shared\/gesture_lab\.|^pages\/settings\/gesture_editor\./, mouse],
];
const docs =
  /^(?:(?:README(?:\.zh-CN)?|CONTRIBUTING|CHANGELOG|SECURITY|PRIVACY|TRADEMARK|PROJECT_CHARTER)\.md|docs\/.+\.md)$/;

function e2eScriptPath(id) {
  if (id === "studio") return "tests/e2e/studio/e2e_studio.js";
  return `tests/e2e/${id.endsWith("_canary") ? "canary" : "core"}/e2e_${id}.js`;
}

export function selectE2e(files) {
  if (!files.length) return null;
  const scripts = new Set();
  for (const file of files) {
    if (docs.test(file)) continue;
    // 单测本身由基础阶段全部执行。未知的测试夹具和辅助脚本仍走全量。
    if (/^tests\/(?:unit_tests|dom_tests|browser_toolbox|build_tests)\/.+_test\.js$/.test(file)) {
      continue;
    }
    const rule = rules.find(([pattern]) => pattern.test(file));
    if (!rule) return null;
    for (const id of rule[1]) scripts.add(e2eScriptPath(id));
  }
  return scripts;
}

export async function changedE2e(base, cwd = Deno.cwd()) {
  if (!/^[0-9a-f]{40}$/.test(base) || /^0+$/.test(base)) return null;
  const git = (...args) => new Deno.Command("git", { args, cwd, stderr: "piped" }).output();
  try {
    if (!(await git("merge-base", "--is-ancestor", base, "HEAD")).success) return null;
    // 重命名同时检查旧路径和新路径，NUL 分隔保留换行等合法文件名。
    const diff = await git("diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--");
    if (!diff.success) return null;
    const names = new TextDecoder("utf-8", { fatal: true }).decode(diff.stdout);
    return selectE2e(names.split("\0").filter(Boolean));
  } catch {
    return null;
  }
}
