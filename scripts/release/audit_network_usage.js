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
  "pages/popup/action.js",
  "pages/action.html",
  "pages/popup/action.css",
  "pages/popup/action_links.js",
  "pages/popup/popup_context.js",
  "pages/popup/popup_renderer.js",
  "pages/popup/popup_layout.css",
  "pages/popup/popup_layout_builder.js",
  "pages/command_center/command_center.js",
  "pages/command_center.html",
  "pages/command_center/command_center.css",
  "pages/command_center/command_center_page.js",
  "pages/command_panel_page.html",
  "pages/command_center/command_panel_page.js",
  "pages/smart_selection_page.html",
  "pages/smart_selection/smart_selection_page.js",
  "pages/smart_selection/smart_selection_page.css",
  "pages/highlight_input.html",
  "pages/highlight_input.js",
  "pages/tab_full_text_search.html",
  "pages/tab_full_text_search/tab_full_text_search.css",
  "pages/tab_full_text_search/tab_full_text_search.js",
  "pages/tab_full_text_search",
  "pages/settings/tool_settings.js",
  "pages/settings/tool_settings.css",
  "pages/settings/binding_editor.js",
  "pages/browser_toolbox",
  "pages/ui_component_messenger.js",
  "pages/hud_page.js",
  "pages/settings/mouse_options.js",
  "pages/mouse_options.html",
  "pages/settings/gesture_editor.css",
  "pages/tab_list/tab_list.js",
  "pages/tab_list.html",
  "pages/tab_list/tab_list.css",
  "pages/tab_list",
  "pages/popup/link_copy.js",
  "pages/popup/link_copy.css",
  "pages/popup/link_share.js",
  "pages/link_share.html",
  "pages/popup/link_share.css",
  "pages/tools",
  "vendor/yaml.js",
  "vendor/qr",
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
  // 既有帮助链接、搜索示例和 SVG 命名空间只是静态内容，不属于网络调用。
  { file: "pages/popup/popup_renderer.js", text: "link.href = \"https://github.com/ns3154/browser-toolbox/blob/main/docs/permissions.md\";" },
  { file: "pages/mouse_options.html", text: "<p data-i18n=\"searchStep1Desc\">One entry per line as \"keyword: search_url [name]\" (e.g. g: https://google.com/search?q=%s Google), then click Save settings.</p>" },
  { file: "pages/mouse_options.html", text: "placeholder=\"g: https://google.com/search?q=%s Google\"></textarea>" },
  { file: "pages/mouse_options.html", text: "<dd data-i18n=\"searchSyntaxFormatDesc\">Format: keyword: URL [display name] (e.g. g: https://google.com/search?q=%s Google). %s is replaced with the URL-encoded query, %S keeps the raw query, or it is appended if omitted.</dd>" },
  { file: "pages/settings/binding_editor.js", text: "const SVG_NS = \"http://www.w3.org/2000/svg\";" },
  { file: "pages/tab_list/tab_list.js", text: "const SVG_NS = \"http://www.w3.org/2000/svg\";" },
  { file: "pages/settings/gesture_editor.css", text: "background-image: url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='15' height='15' viewBox='0 0 24 24' fill='none' stroke='%238D96AA' stroke-width='2' stroke-linecap='round'%3E%3Ccircle cx='11' cy='11' r='6.5'/%3E%3Cpath d='m16 16 5 5'/%3E%3C/svg%3E\");" },
  { file: "background_scripts/browser_toolbox/tools/tool_context_menu_manager.js", text: 'documentUrlPatterns: ["http://*/*", "https://*/*"],' },
  // 原生菜单的匹配条件和受限页标题的本地校验占位地址均不会发起请求。
  { file: "background_scripts/browser_toolbox/tools/tool_context_menu_manager.js", text: 'documentUrlPatterns: ["http://*/*", "https://*/*"] }));' },
  { file: "pages/tab_list/tab_list.js", text: 'const checked = buildLinkOutput([{ title: tab.title, url: "https://restricted.invalid/" }], { format: "url", stripTracking: false, merge: false }).rows?.[0];' },
  { file: "background_scripts/browser_toolbox/compat/completion_suggestions.js", text: "constructor({ fetcher = fetch, engines = adapters, now = Date.now, delay = null } = {}) {" },
  { file: "background_scripts/browser_toolbox/compat/completion_suggestions.js", text: "const response = await this.fetcher(engine.getUrl(sent), { signal: controller.signal });" },
  { file: "content_scripts/ui_component.js", text: "const response = await fetch(chrome.runtime.getURL(\"content_scripts/vimium.css\"));" },
  { file: "content_scripts/browser_toolbox/compat/ui_runtime.js", text: "const response = await fetch(chrome.runtime.getURL(\"content_scripts/vimium.css\"));" },
  { file: "background_scripts/browser_toolbox/settings/configuration_writer.js", text: "const OLD_SEARCH_DEFAULT = \"bd: https://www.baidu.com/s?wd=%s 百度\";" },
  { file: "background_scripts/browser_toolbox/settings/configuration_writer.js", text: "const NEW_SEARCH_DEFAULT = \"g: https://google.com/search?q=%s Google\";" },
  { file: "lib/browser_toolbox/settings/settings_schema.js", text: "defaultSiteRule(\"builtin-google-docs\", \"https://docs.google.com/*\")," },
  { file: "lib/browser_toolbox/settings/settings_schema.js", text: "defaultSiteRule(\"builtin-notion\", \"https://*.notion.so/*\")," },
  { file: "lib/browser_toolbox/settings/settings_schema.js", text: "defaultSiteRule(\"builtin-stackblitz\", \"https://stackblitz.com/*\")," },
  { file: "lib/browser_toolbox/settings/settings_schema.js", text: "defaultSiteRule(\"builtin-codesandbox\", \"https://codesandbox.io/*\")," },
  { file: "lib/browser_toolbox/settings/settings_schema.js", text: "defaultSiteRule(\"builtin-codepen\", \"https://codepen.io/*\")," },
  { file: "background_scripts/browser_toolbox/commands/browser_command_adapter.js", text: "const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;" },
  { file: "lib/browser_toolbox/protocol/command_invocation.js", text: "url = new URL(value, globalThis.location?.href || \"https://browsertoolbox.invalid/\");" },
  { file: "lib/browser_toolbox/protocol/command_definitions.js", text: "{\"name\":\"createTab\",\"desc\":\"Create new tab\",\"options\":{\"(any url)\":\"Open this URL, rather than the browser's new tab page. E.g.: `map X createTab https://example.com`\",\"window\":\"Create the tab in a new window\",\"incognito\":\"Create the tab in an incognito window\",\"position\":\"Where to place the tab in the tab bar. One of `start`, `before`, `after`, `end`. `after` is the default.\"},\"group\":\"tabs\",\"background\":true,\"repeatLimit\":20,\"execution\":\"background\",\"dangerous\":true,\"requiredPermissions\":[\"tabs\"],\"countPolicy\":{\"confirmationThreshold\":20,\"otherInputHardLimit\":10}}," },
  { file: "content_scripts/mouse/drag_context_classifier.js", text: "const url = new URL(value, globalThis.location?.href || \"https://browsertoolbox.invalid/\");" },
  { file: "content_scripts/mouse/gesture_overlay.js", text: "const SVG_NS = \"http://www.w3.org/2000/svg\";" },
  { file: "pages/tools/markdown_workspace.js", text: "const SVG_NS = \"http://www.w3.org/2000/svg\";" },
  { file: "pages/tools/markdown_workspace.css", text: "background-image: url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23889690' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\");" },
  { file: "lib/browser_toolbox/tools/tool_icons.js", text: "const svg = documentRef.createElementNS(\"http://www.w3.org/2000/svg\", \"svg\");" },
  { file: "lib/browser_toolbox/tools/tool_icons.js", text: "const path = documentRef.createElementNS(\"http://www.w3.org/2000/svg\", \"path\");" },
  { file: "content_scripts/document_formatter/document_formatter.js", text: "const HTML_NAMESPACE = \"http://www.w3.org/1999/xhtml\";" },
  { file: "pages/settings/mouse_options.js", text: "const svg = document.createElementNS(\"http://www.w3.org/2000/svg\", \"svg\");" },
  { file: "pages/settings/mouse_options.js", text: "const path = document.createElementNS(\"http://www.w3.org/2000/svg\", \"path\");" },
  { file: "pages/settings/mouse_options.js", text: "pattern: \"https://example.com/*\"," },
];
const archiveRequestFile = "pages/tools/markdown/attachments.js";
// deno-fmt-ignore
const archiveRequest = 'const response = await fetch(record.info.requestUrl, { method: "GET", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", signal: thisController.signal });';
const pageImageFetchFile = "background_scripts/browser_toolbox/page_actions/page_image_fetch.js";
// deno-fmt-ignore
const pageImageFetchRequest = 'const response = await fetch(current.requestUrl, { method: "GET", credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", cache: "no-store", signal: controller.signal });';
const legacyCssFile = "background_scripts/main.js";
const legacyCssSource = 'const url = chrome.runtime.getURL("content_scripts/vimium.css");';
const legacyCssFetch = "fetch(url).then(async (response) => {";
const embeddedWorkbenchFile = "pages/tools/index.js";
// deno-fmt-ignore
const embeddedWorkbenchFetch = 'const response = await fetch(chrome.runtime.getURL("pages/tools/index.html"), { signal: session.controller.signal });';
const commandPanelFile = "pages/command_center/command_panel_page.js";
const commandPanelFetch =
  'fetch(chrome.runtime.getURL("pages/command_center.html")).then((response) => response.text()),';

// 只允许编辑器插入无主机的 Markdown 模板。连同本地包装函数和分支边界精确匹配。
const markdownEdit = "pages/tools/studio/markdown_edit/edit.js";
const linkTemplate = [
  "  const wrap = (a, b = a) => edit(start, end, a + fill + b, a.length, fill.length);",
  '  if (kind === "Bold") return wrap("**");',
  '  if (kind === "Italic") return wrap("*");',
  '  if (kind === "Link" || kind === "Image") {',
  '    return wrap(kind === "Image" ? "![" : "[", "](https://)");',
  "  }",
];

// 仅接受请求转换器返回的示例字符串。锁定转义、拼接和相邻函数边界，
// 即使在同一文件内也不能把调用移位、追加表达式或换成可执行请求。
const requestExample = String.raw`function literal(v) {
  return JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}
function fetchCode(r, url, headers, body) {
  const duplicate = new Set(headers.map((x) => x[0].toLowerCase())).size !== headers.length;
  const parts = ["method: " + literal(r.method)];
  if (headers.length) {
    const lines = headers.map(([k, v]) =>
      duplicate ? literal([k, v]) : literal(k) + ": " + literal(v)
    );
    parts.push(
      "headers: " + (duplicate ? "[" : "{") + "\n      " + lines.join(",\n      ") + "\n    " +
        (duplicate ? "]" : "}"),
    );
  }
  if (body !== undefined && !["GET", "HEAD"].includes(r.method)) {
    parts.push("body: " + literal(body));
  }
  return "const res = await fetch(\n  " + literal(url) + ",\n  {\n    " + parts.join(",\n    ") +
    "\n  }\n);";
}
function javaCode(r, url, headers, body) {`.split("\n");

function exampleLine(file, lines) {
  if (file !== "pages/tools/studio/curl_convert/generate.js") return -1;
  const start = lines.indexOf(requestExample[0]);
  if (start < 0 || !requestExample.every((line, offset) => lines[start + offset] === line)) {
    return -1;
  }
  return start + requestExample.findIndex((line) => line.includes("await fetch("));
}

export function auditNetworkLines(file, contents) {
  const findings = [];
  let archiveRequests = 0;
  let pageImageFetchRequests = 0;
  let legacyCssRequests = 0;
  let embeddedWorkbenchRequests = 0;
  let commandPanelRequests = 0;
  const lines = contents.split(/\r?\n/);
  const example = exampleLine(file, lines);
  // 仅编辑器工具栏的单个 SVG 元素使用此命名空间，重复声明仍须审计。
  const iconNamespace =
    'const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");';
  const iconLine = file === "pages/tools/studio/markdown_edit/index.js"
    ? lines.findIndex((line) => line.trim() === iconNamespace)
    : -1;
  if (file === markdownEdit) {
    // 分段字符串拼成协议、动态引入和协议相对地址均不属于模板。
    const rest = lines.join("\n").replace(linkTemplate.join("\n"), "");
    const joined = rest.replace(
      /["'`]\s*\+\s*["'`]/g,
      "",
    );
    if (
      /https?:\/\//i.test(joined) ||
      /\bimport\s*\(|["'`]\/\/\w/i.test(contents) ||
      /\bkind\s*===\s*["'](?:Link|Image)["']/.test(rest)
    ) findings.push(`${file}: 非模板地址或动态引入`);
  }
  lines.forEach((line, index) => {
    for (const [regexp, label] of patterns) {
      if (!regexp.test(line)) continue;
      // 上游解释性注释中的来源链接不发起网络请求，执行语句仍按固定清单检查。
      if (label === "http(s) URL" && /^\s*\/\//.test(line)) continue;
      const isArchiveRequest = label === "fetch" && file === archiveRequestFile &&
        line.trim() === archiveRequest;
      if (isArchiveRequest) archiveRequests++;
      const isPageImageFetch = label === "fetch" && file === pageImageFetchFile &&
        line.trim() === pageImageFetchRequest;
      if (isPageImageFetch) pageImageFetchRequests++;
      const isLegacyCss = label === "fetch" && file === legacyCssFile &&
        line.trim() === legacyCssFetch && lines[index - 1]?.trim() === legacyCssSource;
      if (isLegacyCss) legacyCssRequests++;
      const isEmbeddedWorkbench = label === "fetch" && file === embeddedWorkbenchFile &&
        line.trim() === embeddedWorkbenchFetch;
      if (isEmbeddedWorkbench) embeddedWorkbenchRequests++;
      const isCommandPanel = label === "fetch" && file === commandPanelFile &&
        line.trim() === commandPanelFetch;
      if (isCommandPanel) commandPanelRequests++;
      const isLinkTemplate = file === markdownEdit && label === "http(s) URL" &&
        linkTemplate.every((expected, offset) => lines[index - 4 + offset] === expected) &&
        lines.indexOf(line) === index;
      const isIcon = index === iconLine && label === "http(s) URL";
      const isExample = index === example && label === "fetch";
      const isAllowed = isExample || isIcon || isLinkTemplate || isArchiveRequest ||
        isPageImageFetch || isLegacyCss ||
        isEmbeddedWorkbench ||
        isCommandPanel ||
        allowed.some((item) => item.file === file && line.trim() === item.text);
      if (!isAllowed) findings.push(`${file}:${index + 1}: ${label}`);
    }
  });
  if (archiveRequests > 1) findings.push(`${file}: 附件请求调用点重复`);
  if (pageImageFetchRequests > 1) findings.push(`${file}: 提取图片请求调用点重复`);
  if (legacyCssRequests > 1) findings.push(`${file}: 本地样式请求调用点重复`);
  if (embeddedWorkbenchRequests > 1) findings.push(`${file}: 本地工作台模板调用点重复`);
  if (commandPanelRequests > 1) findings.push(`${file}: 命令面板模板调用点重复`);
  return {
    findings,
    archiveRequests,
    pageImageFetchRequests,
    legacyCssRequests,
    embeddedWorkbenchRequests,
    commandPanelRequests,
  };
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

export async function collectNetworkFiles() {
  const files = [];
  for (const root of roots) await collect(root, files);
  return files;
}

if (import.meta.main) {
  const files = await collectNetworkFiles();
  const findings = [];
  let archiveRequests = 0;
  let pageImageFetchRequests = 0;
  let legacyCssRequests = 0;
  let embeddedWorkbenchRequests = 0;
  let commandPanelRequests = 0;
  for (const file of files) {
    const result = auditNetworkLines(file, await Deno.readTextFile(file));
    findings.push(...result.findings);
    archiveRequests += result.archiveRequests;
    pageImageFetchRequests += result.pageImageFetchRequests;
    legacyCssRequests += result.legacyCssRequests;
    embeddedWorkbenchRequests += result.embeddedWorkbenchRequests;
    commandPanelRequests += result.commandPanelRequests;
  }
  if (archiveRequests !== 1) findings.push("附件请求调用点必须恰好一处");
  if (pageImageFetchRequests !== 1) findings.push("提取图片请求调用点必须恰好一处");
  if (legacyCssRequests !== 1) findings.push("原有本地样式请求调用点必须恰好一处");
  if (embeddedWorkbenchRequests !== 1) findings.push("本地工作台模板调用点必须恰好一处");
  if (commandPanelRequests !== 1) findings.push("命令面板模板调用点必须恰好一处");
  if (findings.length > 0) {
    console.error("发现未列入白名单的新增网络调用：");
    console.error(findings.join("\n"));
    Deno.exit(1);
  }
  console.log(
    `网络审计通过：已扫描 ${files.length} 个模块文件，调用仅包含已登记的本地资源、既有在线建议、Markdown 资源及提取图片受控请求。`,
  );
}
