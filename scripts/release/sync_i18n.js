// _locales 是翻译的唯一事实源；生成同步可用的内置文案，避免内容脚本首开等待异步加载。
const projectRoot = new URL("../../", import.meta.url);
const runtimeFile = new URL("lib/i18n.js", projectRoot);
const contentRuntimeFile = new URL("lib/browser_toolbox/shared/content_i18n.js", projectRoot);
const startMarker = "  // 本地化消息开始：由 scripts/release/sync_i18n.js 生成，请修改 _locales。";
const endMarker = "  // 本地化消息结束。";
const contentExactKeys = new Set([
  "cancel",
  "close",
  "gestureCancelled",
  "gestureUnrecognized",
  "mouseNativeMenuRetryHint",
  "markUnavailable",
  "smartSelectionInvalidSelection",
  "smartSelectionCopied",
  "smartSelectionStatusTooLarge",
  "smartSelectionLocalOutcomeUnknown",
]);

function isContentKey(key) {
  return contentExactKeys.has(key) ||
    key.startsWith("gestureDirection") ||
    key.startsWith("documentFormatter") ||
    key.startsWith("command_");
}

function renderCatalogBlock(catalogs, filterKey = null) {
  const lines = [
    startMarker,
    "  // 未用到的语言不构造完整目录；第一次读取仍同步完成，切换后缓存保持不变。",
    "  const catalogCache = Object.create(null);",
    "  // deno-fmt-ignore",
    "  const catalogs = {",
  ];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    lines.push(
      `    get ${JSON.stringify(locale)}() { return catalogCache[${JSON.stringify(locale)}] ||= {`,
    );
    for (const [key, value] of Object.entries(catalog)) {
      if (filterKey && !filterKey(key)) continue;
      lines.push(`      ${JSON.stringify(key)}: ${JSON.stringify(value)},`);
    }
    lines.push("    }; },");
  }
  lines.push("  };", endMarker);
  return lines.join("\n");
}

async function applyCatalogBlock(file, block, check) {
  const source = await Deno.readTextFile(file);
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < start) throw new Error(`未找到内置文案的生成区间：${file.pathname}`);
  const result = source.slice(0, start) + block + source.slice(end + endMarker.length);
  if (check && result !== source) {
    throw new Error(
      "内置文案未同步，请运行 deno run --allow-read --allow-write scripts/release/sync_i18n.js",
    );
  }
  if (!check && result !== source) await Deno.writeTextFile(file, result);
}

// 这三条共用状态由 pageMessages 随提取面板下发，不进入常驻内容脚本。
const transferKeys = new Set(["pageActionSending", "pageActionStarted", "pageActionSendFailed"]);

async function assertContentKeysCovered(directoryUrl, fullCatalog) {
  for await (const entry of Deno.readDir(directoryUrl)) {
    const childUrl = new URL(entry.name + (entry.isDirectory ? "/" : ""), directoryUrl);
    if (entry.isDirectory) {
      await assertContentKeysCovered(childUrl, fullCatalog);
    } else if (entry.name.endsWith(".js")) {
      const source = await Deno.readTextFile(childUrl);
      for (const match of source.matchAll(/(?:localizedMessage|hasMessage|message)\("([a-zA-Z0-9_]+)"/g)) {
        // 这三个脚本只在点击后注入，由后台随本次操作传入对应语言的小目录。
        const pagePrefix = {
          "page_tables.js": "pageTables",
          "page_images.js": "pageImages",
          "page_highlight.js": "pageHighlight",
        }[entry.name];
        const transfer = (pagePrefix === "pageTables" || pagePrefix === "pageImages") &&
          transferKeys.has(match[1]);
        if (pagePrefix && childUrl.href === new URL("content_scripts/browser_toolbox/page_actions/" + entry.name, projectRoot).href &&
          (match[1].startsWith(pagePrefix) || transfer) && Object.hasOwn(fullCatalog, match[1])) continue;
        if (!isContentKey(match[1])) {
          throw new Error(`内容脚本引用了未收录进 content_i18n.js 的文案键：${match[1]} (${childUrl.pathname})`);
        }
      }
    }
  }
}

export async function synchronizeCatalogs({ check = false } = {}) {
  const locales = [];
  for await (const entry of Deno.readDir(new URL("_locales/", projectRoot))) {
    if (entry.isDirectory) locales.push(entry.name);
  }
  const catalogs = {};
  for (const locale of locales.sort()) {
    const entries = JSON.parse(
      await Deno.readTextFile(new URL(`_locales/${locale}/messages.json`, projectRoot)),
    );
    catalogs[locale] = Object.fromEntries(
      Object.entries(entries).map(([key, entry]) => {
        if (typeof entry.message !== "string" || !entry.message.trim()) {
          throw new Error(`${locale}.${key} 缺少翻译`);
        }
        return [key, entry.message];
      }),
    );
  }
  const keys = Object.keys(catalogs.en).sort();
  const tokens = (text) =>
    (text.match(/\{[a-zA-Z][a-zA-Z0-9_]*\}|\$[a-zA-Z0-9_]+\$/g) || []).sort();
  for (const [locale, catalog] of Object.entries(catalogs)) {
    if (JSON.stringify(Object.keys(catalog).sort()) !== JSON.stringify(keys)) {
      throw new Error(`${locale} 的文案键与英文不一致`);
    }
    for (const key of keys) {
      if (JSON.stringify(tokens(catalog[key])) !== JSON.stringify(tokens(catalogs.en[key]))) {
        throw new Error(`${locale}.${key} 的占位符与英文不一致`);
      }
    }
  }
  await assertContentKeysCovered(new URL("content_scripts/", projectRoot), catalogs.en);
  await applyCatalogBlock(runtimeFile, renderCatalogBlock(catalogs), check);
  await applyCatalogBlock(contentRuntimeFile, renderCatalogBlock(catalogs, isContentKey), check);
  return { locales, messageCount: keys.length };
}

if (import.meta.main) {
  const result = await synchronizeCatalogs({ check: Deno.args.includes("--check") });
  console.log(
    `本地化一致性检查通过：${result.locales.length} 种语言，每种 ${result.messageCount} 条文案。`,
  );
}
