// 审计新增模块及已接入运行时的页面；只允许逐行登记的本地资源和既有在线建议路径。
const roots = [
  "lib/browser_toolbox",
  "background_scripts/browser_toolbox",
  "background_scripts/main.js",
  "content_scripts/mouse",
  "content_scripts/browser_toolbox",
  "content_scripts/document_formatter",
  // 已接入 RuntimeHost 的兼容模块纳入审计；未迁入的旧补全网络路径由 Phase 0 清单逐项登记。
  "content_scripts/vimium_frontend.js",
  "content_scripts/mode_normal.js",
  "content_scripts/mode_insert.js",
  "content_scripts/mode_find.js",
  "content_scripts/mode_visual.js",
  "content_scripts/scroller.js",
  "content_scripts/hud.js",
  "content_scripts/ui_component.js",
  "content_scripts/link_hints.js",
  "content_scripts/vomnibar.js",
  "content_scripts/marks.js",
  "pages/vomnibar_page.js",
  "pages/action.js",
  "pages/command_center.js",
  "pages/tool_settings.js",
  "pages/browser_toolbox",
  "pages/ui_component_messenger.js",
  "pages/hud_page.js",
  "pages/mouse_options.js",
  "pages/tab_list.js",
  "pages/tools",
  "vendor/yaml.js",
];
const patterns = [
  [/\bfetch\s*\(|\bfetch\s*[,;}]|\.fetcher\s*\(/, "fetch"],
  [/\bXMLHttpRequest\b/, "XMLHttpRequest"],
  [/\bWebSocket\b/, "WebSocket"],
  [/\bEventSource\b/, "EventSource"],
  [/\bsendBeacon\s*\(/, "sendBeacon"],
  [/\bimportScripts\s*\(/, "importScripts"],
  [/\bhttps?:\/\//, "http(s) URL"],
];
// 固定文件和完整语句逐项登记；同一行追加其他调用也不能通过。
// deno-fmt-ignore
const allowed = [
  { file: "background_scripts/browser_toolbox/completion_suggestions.js", text: "constructor({ fetcher = fetch, engines = adapters, now = Date.now, delay = null } = {}) {" },
  { file: "background_scripts/browser_toolbox/completion_suggestions.js", text: "const response = await this.fetcher(engine.getUrl(sent), { signal: controller.signal });" },
  { file: "content_scripts/ui_component.js", text: "const response = await fetch(chrome.runtime.getURL(\"content_scripts/vimium.css\"));" },
  { file: "content_scripts/browser_toolbox/ui_runtime.js", text: "const response = await fetch(chrome.runtime.getURL(\"content_scripts/vimium.css\"));" },
  { file: "background_scripts/browser_toolbox/configuration_writer.js", text: "const OLD_SEARCH_DEFAULT = \"bd: https://www.baidu.com/s?wd=%s 百度\";" },
  { file: "background_scripts/browser_toolbox/configuration_writer.js", text: "const NEW_SEARCH_DEFAULT = \"g: https://google.com/search?q=%s Google\";" },
  { file: "lib/browser_toolbox/settings_schema.js", text: "defaultSiteRule(\"builtin-google-docs\", \"https://docs.google.com/*\")," },
  { file: "lib/browser_toolbox/settings_schema.js", text: "defaultSiteRule(\"builtin-notion\", \"https://*.notion.so/*\")," },
  { file: "lib/browser_toolbox/settings_schema.js", text: "defaultSiteRule(\"builtin-stackblitz\", \"https://stackblitz.com/*\")," },
  { file: "lib/browser_toolbox/settings_schema.js", text: "defaultSiteRule(\"builtin-codesandbox\", \"https://codesandbox.io/*\")," },
  { file: "lib/browser_toolbox/settings_schema.js", text: "defaultSiteRule(\"builtin-codepen\", \"https://codepen.io/*\")," },
  { file: "background_scripts/browser_toolbox/browser_command_adapter.js", text: "const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;" },
  { file: "lib/browser_toolbox/command_invocation.js", text: "url = new URL(value, globalThis.location?.href || \"https://browsertoolbox.invalid/\");" },
  { file: "lib/browser_toolbox/command_definitions.js", text: "{\"name\":\"createTab\",\"desc\":\"Create new tab\",\"options\":{\"(any url)\":\"Open this URL, rather than the browser's new tab page. E.g.: `map X createTab https://example.com`\",\"window\":\"Create the tab in a new window\",\"incognito\":\"Create the tab in an incognito window\",\"position\":\"Where to place the tab in the tab bar. One of `start`, `before`, `after`, `end`. `after` is the default.\"},\"group\":\"tabs\",\"background\":true,\"repeatLimit\":20,\"execution\":\"background\",\"dangerous\":true,\"requiredPermissions\":[\"tabs\"],\"countPolicy\":{\"confirmationThreshold\":20,\"otherInputHardLimit\":10}}," },
  { file: "content_scripts/mouse/drag_context_classifier.js", text: "const url = new URL(value, globalThis.location?.href || \"https://browsertoolbox.invalid/\");" },
  { file: "content_scripts/mouse/gesture_overlay.js", text: "const SVG_NS = \"http://www.w3.org/2000/svg\";" },
  { file: "pages/tools/markdown_workspace.js", text: "const SVG_NS = \"http://www.w3.org/2000/svg\";" },
  { file: "pages/tools/markdown_workspace.css", text: "background-image: url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23889690' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\");" },
  { file: "lib/browser_toolbox/tools/tool_icons.js", text: "const svg = documentRef.createElementNS(\"http://www.w3.org/2000/svg\", \"svg\");" },
  { file: "lib/browser_toolbox/tools/tool_icons.js", text: "const path = documentRef.createElementNS(\"http://www.w3.org/2000/svg\", \"path\");" },
  { file: "content_scripts/document_formatter/document_formatter.js", text: "const HTML_NAMESPACE = \"http://www.w3.org/1999/xhtml\";" },
  { file: "pages/mouse_options.js", text: "const svg = document.createElementNS(\"http://www.w3.org/2000/svg\", \"svg\");" },
  { file: "pages/mouse_options.js", text: "const path = document.createElementNS(\"http://www.w3.org/2000/svg\", \"path\");" },
  { file: "pages/mouse_options.js", text: "pattern: \"https://example.com/*\"," },
];
const archiveRequestFile = "pages/tools/markdown/attachments.js";
// deno-fmt-ignore
const archiveRequest = 'const response = await fetch(record.info.requestUrl, { method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", signal: thisController.signal });';
const legacyCssFile = "background_scripts/main.js";
const legacyCssSource = 'const url = chrome.runtime.getURL("content_scripts/vimium.css");';
const legacyCssFetch = "fetch(url).then(async (response) => {";

export function auditNetworkLines(file, contents) {
  const findings = [];
  let archiveRequests = 0;
  let legacyCssRequests = 0;
  const lines = contents.split("\n");
  lines.forEach((line, index) => {
    for (const [regexp, label] of patterns) {
      if (!regexp.test(line)) continue;
      // 上游解释性注释中的来源链接不发起网络请求，执行语句仍按固定清单检查。
      if (label === "http(s) URL" && /^\s*\/\//.test(line)) continue;
      const isArchiveRequest = label === "fetch" && file === archiveRequestFile &&
        line.trim() === archiveRequest;
      if (isArchiveRequest) archiveRequests++;
      const isLegacyCss = label === "fetch" && file === legacyCssFile &&
        line.trim() === legacyCssFetch && lines[index - 1]?.trim() === legacyCssSource;
      if (isLegacyCss) legacyCssRequests++;
      const isAllowed = isArchiveRequest || isLegacyCss ||
        allowed.some((item) => item.file === file && line.trim() === item.text);
      if (!isAllowed) findings.push(`${file}:${index + 1}: ${label}`);
    }
  });
  if (archiveRequests > 1) findings.push(`${file}: 附件请求调用点重复`);
  if (legacyCssRequests > 1) findings.push(`${file}: 本地样式请求调用点重复`);
  return { findings, archiveRequests, legacyCssRequests };
}

async function collect(root, files) {
  try {
    const stat = await Deno.stat(root);
    if (stat.isFile) files.push(root);
    else {
      for await (const entry of Deno.readDir(root)) await collect(`${root}/${entry.name}`, files);
    }
  } catch (_) {
    console.error(`无法读取审计目标: ${root}`);
    Deno.exit(1);
  }
}

if (import.meta.main) {
  const files = [];
  for (const root of roots) await collect(root, files);
  const findings = [];
  let archiveRequests = 0;
  let legacyCssRequests = 0;
  for (const file of files) {
    const result = auditNetworkLines(file, await Deno.readTextFile(file));
    findings.push(...result.findings);
    archiveRequests += result.archiveRequests;
    legacyCssRequests += result.legacyCssRequests;
  }
  if (archiveRequests !== 1) findings.push("附件请求调用点必须恰好一处");
  if (legacyCssRequests !== 1) findings.push("原有本地样式请求调用点必须恰好一处");
  if (findings.length > 0) {
    console.error("发现未列入白名单的新增网络调用：");
    console.error(findings.join("\n"));
    Deno.exit(1);
  }
  console.log(
    `网络审计通过：已扫描 ${files.length} 个模块文件，调用仅包含已登记的本地资源、既有在线建议及 Markdown 资源。`,
  );
}
