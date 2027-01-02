// SPDX-License-Identifier: GPL-3.0-or-later
// 只读真实目录和源码，不启动浏览器、Worker 或构建。
import assert from "node:assert/strict";
import { posix } from "node:path";
import { auditNetworkLines, collectNetworkFiles } from "../../scripts/release/audit_network_usage.js";
import { isRuntimeFile, isSourceFile, selectSourceFiles } from "../../scripts/release/release_artifacts.js";
import { synchronizeCatalogs } from "../../scripts/release/sync_i18n.js";
import "../../lib/i18n.js";
import "../../lib/browser_toolbox/tools/tool_contract.js";
import "../../lib/browser_toolbox/tools/tool_registry.js";
import "../../lib/browser_toolbox/tools/tool_catalog.js";
import "../../lib/browser_toolbox/shared/value_utils.js";
import "../../lib/browser_toolbox/settings/settings_schema.js";
import "../../pages/tools/tool_loader.js";
import { validateLaunch } from "../../pages/tools/studio/shared/handoff/transaction.js";
import { factories, styles } from "../../pages/tools/studio/shared/modules.js";
import { format } from "../../pages/tools/studio/markdown_edit/edit.js";
import { t } from "../../pages/tools/studio/shared/ui.js";

const studio = "pages/tools/studio/";
const registry = globalThis.BrowserToolboxToolRegistry;

Deno.test("五语逐键切换，核对注册表、页面按需目录、占位符及内容脚本边界", async () => {
  const { locales } = await synchronizeCatalogs({ check: true });
  assert.deepEqual(locales.sort(), ["en", "es", "ja", "zh_CN", "zh_TW"]);
  const i18n = globalThis.BrowserToolboxI18n;
  const content = await Deno.readTextFile("lib/browser_toolbox/shared/content_i18n.js");
  const previous = i18n.locale();
  try {
    for (const locale of [...locales, "en"]) {
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      assert.equal(i18n.setLocale(locale), locale);
      const page = i18n.pageMessages("studioPageSource", locale);
      for (const [key, { message }] of Object.entries(catalog)) {
        assert.equal(i18n.message(key), message, key);
        if (!/^(studio|catalog)/.test(key)) continue;
        assert(!content.includes('"' + key + '":'), key);
        assert.equal(page[key], key.startsWith("studioPageSource") ? message : undefined, key);
      }
      const outline = i18n.pageMessages("studio17", locale);
      assert.equal(Object.keys(outline).filter((key) => key.startsWith("studio17")).length, 30);
      assert.equal(outline.languageTag, locale.replace("_", "-"));
      for (const [key, message] of Object.entries(outline)) {
        if (key === "languageTag") continue;
        assert(key.startsWith("studio17") || key.startsWith("pageAction") || key === "close");
        assert.equal(message, catalog[key].message);
      }
      for (const id of registry.STUDIO_IDS) {
        const { titleKey, descriptionKey, keywordKeys } = registry.get(id);
        for (const key of [titleKey, descriptionKey, ...keywordKeys]) assert(catalog[key], key);
      }
      assert.notEqual(t("catalogPending"), t("catalogDraftPending"));
      assert.match(t("studio01Position", { line: 123, column: 456 }), /123.*456/);
    }
  } finally {
    i18n.setLocale(previous);
  }
});

Deno.test("Markdown 无主机链接和图片仅写入正文，网络规则拒绝变体", async () => {
  const file = studio + "markdown_edit/edit.js";
  const source = await Deno.readTextFile(file);
  for (const kind of ["Link", "Image"]) {
    assert.equal(
      format({ text: "标题", start: 0, end: 2 }, kind, "").text,
      (kind === "Image" ? "!" : "") + "[标题](https://)",
    );
  }
  const check = (text) => auditNetworkLines(file, text).findings.length;
  assert.equal(check(source), 0);
  assert(auditNetworkLines(studio + "code_format/edit.js", source).findings.length);
  for (
    const other of [
      source.replace("https://", "https://example.test"),
      source.replace("https://", 'https://" + host + "'),
      source.replace("https://", 'htt" +\n "ps://'),
      source.replace("https://", 'https:" + separator + host + "'),
      source.replace("https://", 'ht" + /* 分隔 */ "tps://'),
      source + '\nconst url = "https:" + "//" + host;',
      source + "\nimportScripts(remote);",
      source + '\nexport { x } from "https://example.test/a.js";',
      source.replace("https://", "HTTPS://example.test"),
      source.replace('](https://)");', '](https://)"); fetch(url);'),
      source.replace('](https://)");', '](https://)"\n + host);'),
      source.replace("=> edit(start", "=> send(start"),
      source + '\nimport "https://example.test/a.js";',
      source + '\nimport("//example.test/a.js");',
      source + "\nimport(url);",
      source + "\nfetch(endpoint);",
      source + "\n" + source,
    ]
  ) assert(check(other) > 0, other.slice(-80));
});

Deno.test("工具资源、按需模块和 Worker 在审计及两个归档范围内", async () => {
  const files = new Set(await collectNetworkFiles());
  const modules = [...files].filter((file) => file.startsWith(studio)).sort();
  assert.deepEqual(await selectSourceFiles(Deno.cwd(), modules), modules);
  const requireFile = (file) => {
    assert(files.has(file), file);
    assert(isRuntimeFile(file) && isSourceFile(file), file);
  };
  requireFile("content_scripts/browser_toolbox/page_actions/studio_outline.js");
  requireFile("content_scripts/browser_toolbox/page_actions/tool_page_source_session.js");
  assert.equal(registry.STUDIO_IDS.length, 21);
  for (const id of registry.STUDIO_IDS) {
    assert.equal(typeof factories[id], "function", id);
    assert(styles[id], id);
    assert(registry.isActive(id), id);
    requireFile("pages/tools/" + styles[id]);
    requireFile("pages/tools/" + styles[id].replace(/style\.css$/, "index.js"));
  }
  for (const name of ["budget", "geometry", "headers", "index", "masks"]) {
    requireFile(studio + "shared/image/" + name + ".js");
  }
  for (
    const name of [
      "cron_expression/cron.js",
      "json_diff/compare.js",
      "json_diff/editor.js",
      "json_diff/results.js",
      "json_diff/window.js",
      "json_diff/worker.js",
      "json_entity/infer.js",
      "json_entity/generate.js",
      "json_entity/view.js",
      "json_entity/worker.js",
      "log_view/index_worker.js",
      "log_view/list.js",
      "log_view/model.js",
      "log_view/reader.js",
      "curl_convert/source.js",
      "sql_restore/worker.js",
      "data_mask/task.js",
      "data_mask/worker.js",
      "page_outline/index.js",
      "image_compress/receive.js",
      "image_compress/view.js",
      "code_format/worker.js",
      "shared/regex/worker.js",
      "image_ocr/engine/worker.js",
      "image_ocr/engine/model_data.js",
      "shared/handoff/slice.js",
    ]
  ) requireFile(studio + name);
  for (const file of files) {
    if (!file.startsWith(studio)) continue;
    requireFile(file);
    if (!file.endsWith(".js")) continue;
    const source = await Deno.readTextFile(file);
    assert.deepEqual(auditNetworkLines(file, source).findings, []);
    for (
      const [, relative] of source.matchAll(
        /(?:from\s+|\bimport\s+|import\(\s*|new URL\(\s*)["'](\.\.?\/[^"']+)["']/g,
      )
    ) {
      const target = posix.join(posix.dirname(file), relative);
      requireFile(target);
    }
  }
  assert(
    (await Deno.readTextFile(studio + "shared/handoff/slice.js")).includes(
      'import("../image/index.js")',
    ),
  );
  for (
    const path of [
      "local-development/验收/记录.json",
      studio + "local-development/input.json",
      studio + "capture.log",
      studio + "page_capture/capture.png",
      studio + "image_ocr/input.txt",
      studio + "markdown_edit/draft.md",
      studio + "shared/image/debug.json",
    ]
  ) {
    assert(!isRuntimeFile(path) && !isSourceFile(path));
  }
  for (const path of [studio + "Cookies", studio + "Login Data", studio + "../input.json"]) {
    assert(!isRuntimeFile(path));
    assert.throws(() => isSourceFile(path));
  }
});

Deno.test("编辑器图标只使用唯一的 SVG 命名空间声明，网络调用和其他路径仍拒绝", async () => {
  const file = studio + "markdown_edit/index.js";
  const source = await Deno.readTextFile(file);
  const declaration = 'const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");';
  assert(source.includes(declaration));
  assert.deepEqual(auditNetworkLines(file, source).findings, []);
  for (
    const variant of [
      source + "\n" + declaration,
      source.replace(declaration, declaration + " fetch(url);"),
      source.replace("www.w3.org", "example.test"),
      source.replace("document.createElementNS", "fetch"),
      source.replace('"svg");', '"image");'),
    ]
  ) assert(auditNetworkLines(file, variant).findings.length);
  assert(auditNetworkLines(studio + "code_format/index.js", source).findings.length);
});

Deno.test("五语动态选项、计数和网页提取面板按需下发", async () => {
  const i18n = globalThis.BrowserToolboxI18n;
  const content = await Deno.readTextFile("lib/browser_toolbox/shared/content_i18n.js");
  const previous = i18n.locale();
  try {
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      i18n.setLocale(locale);
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      for (
        const [prefix, names] of Object.entries({
          studio03:
            "ListA ListB Intersection Union OnlyA OnlyB Difference Empty InvalidNumber NonValue Control Ambiguous Leading Limit",
          studio16: "Light Paper Dark Narrow Medium Wide Section Full Selected",
          studio18:
            "OcrHint CompressHint ColorHint Region Visible Full Crop Arrow Box Text Mask Blur",
          studio21: "mixed zh en digits loading preparing recognizing",
        })
      ) {
        for (const suffix of names.split(" ")) {
          const key = prefix + suffix;
          assert.equal(t(key), catalog[key].message, key);
        }
      }
      assert.match(t("studio03Count", { n: 412 }), /412/);
      assert.match(t("studio18Count", { count: 314 }), /314/);
      assert.match(t("studio21CopySelection", { n: 287 }), /287/);
      const counts = t("studio21Count", { lines: 2, n: 27 });
      assert.match(counts, /\b27\b/);
      assert.match(counts, /\b2\b/);
      for (
        const [prefix, action, other] of [
          ["pageImages", "pageImagesSendCompress", "pageTablesSendCompare"],
          ["pageTables", "pageTablesSendCompare", "pageImagesSendCompress"],
        ]
      ) {
        const panel = i18n.pageMessages(prefix, locale);
        assert.equal(panel[other], undefined);
        for (
          const key of [action, "pageActionSending", "pageActionStarted", "pageActionSendFailed"]
        ) {
          assert.equal(panel[key], catalog[key].message, key);
          assert(!content.includes('"' + key + '":'), key);
        }
      }
    }
  } finally {
    i18n.setLocale(previous);
  }
});

Deno.test("请求转换的输出模板不能替代真实调用、换址或移至其他位置", async () => {
  const file = studio + "curl_convert/generate.js";
  const source = (await Deno.readTextFile(file)).replaceAll("\r\n", "\n");
  assert.deepEqual(auditNetworkLines(file, source).findings, []);
  const { parseCurl } = await import("../../pages/tools/studio/curl_convert/parse.js");
  const { generate } = await import("../../pages/tools/studio/curl_convert/generate.js");
  const { slice } = generate(
    parseCurl("curl https://example.test/orders"),
    new Map(),
    "javascript",
  );
  assert.equal(
    slice.text,
    'const res = await fetch(\n  "https://example.test/orders",\n  {\n    method: "GET"\n  }\n);',
  );
  const start = source.indexOf('return "const res = await fetch(');
  const end = source.indexOf("\n}", start);
  assert(start > 0 && end > start);
  const output = source.slice(start, end);
  assert(output.includes("literal(url)"));
  const check = (input) => {
    assert.notEqual(input, source);
    assert(auditNetworkLines(file, input).findings.some((item) => item.endsWith(": fetch")));
  };
  for (
    const replacement of [
      "return fetch(url);",
      "return globalThis.fetch(url);",
      'return "const res = " + fetch(url);',
      output.replace("literal(url)", "literal(other)"),
      output.replace("literal(url)", 'literal("https://example.test")'),
      output.replace("literal(url)", "fetch(url)"),
      output.replace(/;?$/, " + extra;"),
      output + "; fetch(url);",
      output + "\n  fetch(url);",
    ]
  ) check(source.replace(output, replacement));
  check(source.replace("JSON.stringify(v)", "send(v)"));
  check(source.replace("function javaCode(", "function other("));
  check(source.replace("function fetchCode(", "function other("));
  check(source.replace(output, 'return "";') + "\n" + output);
  check(source + "\n" + output);
  assert(auditNetworkLines(studio + "curl_convert/index.js", source).findings.length);
});

Deno.test("插入、代码美化、字段提取、请求和日志的五语动态值与控件", async () => {
  const i18n = globalThis.BrowserToolboxI18n;
  const previous = i18n.locale();
  try {
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      i18n.setLocale(locale);
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      for (
        const [prefix, controls] of Object.entries({
          studioShared: "Below Cursor Append New Insert KeepOriginal",
          studio01: "UndoInsert",
          studio02: "Upper Lower Keep Stale Again Method Python PythonOnly OtherLanguage",
          studio03:
            "Clean Affix Substitute Options UniqueA CopyIN CustomTitle OriginalA PreviewSQL",
          studio05: "Linux Quartz Dialect Expression Keep Policy Gap Fold Impossible Missing",
          studio06:
            "A B Same Duplicate Missing Invalid More String Number Boolean Object Array Stale",
          studio08: "Samples Java Ts Kt Pending Mapping Nullable ConfirmName Precision",
          studio07: "Run Missing Blank Custom Skip Keep Row Key Table Undo",
          studio11:
            "EditMethod Reveal Hide Restore Generate Send CompressedFetch CompressedPython CompressedJava Dict",
          studio21:
            "Preserved Finished Recognized Editable SelectionScope Sync LimitedDiff StoppedImage SourceTitle CompactTitle",
          studio18:
            "Recapture Return ReviewCopy Limited Changed Interrupted SegmentLimit Local SendOcr SendCompress",
          studio17: "Title Search Matches Hit Current Selected CopyLink NoAnchor Back Close",
          studio20: "white black width height Alpha larger ready Waiting Capture Zip",
          studio13: "Confirm Cancel Manual CopyReview CopyOne Send Recommended Conflict",
          studio14: "Position Original Expected Action ValidJson Locked Hidden Kept Reset",
          studio12:
            "Paste Import Prev Next Context Collapse Regex Export Include FixedRange PairOnly SqlPreview MaskPreview PairTarget RawTarget",
        })
      ) {
        for (const suffix of controls.split(" ")) {
          const key = prefix + suffix;
          assert.equal(t(key), catalog[key].message, key);
        }
      }
      for (
        const [key, values] of Object.entries({
          studioSharedBelowRange: { line: 10, first: 11, last: 12 },
          studioSharedDraft: { lines: 28, chars: 372 },
          studioSharedCancelReturn: { name: "OCR" },
          studio01Inserted: { first: 11, last: 12, origin: "OCR", count: 27 },
          studio01Counts: { lines: 30, chars: 400 },
          studio02LargeDetail: { lines: 4820, indent: "Tab" },
          studio02CopyCount: { n: 53 },
          studio02Alternatives: { snippet: "map.put", first: "Java", second: "JavaScript" },
          studio03Based: { op: t("studio03OnlyA"), n: 2 },
          studio03Output: { op: t("studio03OnlyA"), n: 2 },
          studio03AfterUnique: { n: 3 },
          studio03SplitBy: { sep: "|" },
          studio03RepeatExample: { value: "001042", i: 1 },
          studio03ZeroExample: { value: "001042", zeros: "00" },
          studio03QuoteExample: { value: "O'Neil", escaped: "'O''Neil'" },
          studio03Remaining: { n: 1 },
          studio07Stats: { n: 41, rows: 42, missing: 43, out: 44 },
          studio07ToBatch: { n: 47 },
          studio07Warning: { key: "id", value: 1042, n: 4 },
          studio11Compare: { index: 37, key: "limit", old: 22, fresh: 55, value: 20 },
          studio11NoteSummary: { count: 3, name: "limit" },
          studio18SaveRows: { start: "8,001", end: "14,200" },
          studio18SavedRows: { start: "8,001", end: "14,200" },
          studio18Segment: { start: "8,001", end: "14,200" },
          studio18Finished: { total: "14,200" },
          studio11Pending: { count: 31 },
          studio05AtHour: { value: "09" },
          studio05AtMinute: { value: "01" },
          studio05Run: { days: "Mon", time: "09:00", zone: "Asia/Shanghai" },
          studio05Past: { day: "Fri", time: "09:00", next: "Mon", date: "2027-01-04" },
          studio05NeedLinux: { count: 6 },
          studio05NeedQuartz: { count: 5 },
          studio06Review: { g: 2, n: 4 },
          studio06Error: { line: 4, column: 5 },
          studio06Comma: { n: 3 },
          studio06Replace: { s: "B", file: "orders.json" },
          studio08Zip: { n: 3, ext: "java" },
          studio08Original: { n: 4, left: 0 },
          studio08Counts: { n: 1, total: 2, missing: 1, nulls: 0 },
          studio08Precision: { p: 5, s: 2 },
          studio08Viewing: { file: "Order.java", n: 3 },
          studio12ClearField: { field: "ID" },
          studio12Excluded: { filters: "exec-3", id: "t-1048", n: 4 },
          studio12Emails: { n: 2 },
          studio12LineCount: { n: 6 },
          studio12Stats: { entries: 5, lines: 9, stack: 4 },
          studio12Sql: { n: 2 },
          studio12Mask: { n: 6 },
          studio17Local: { name: "章节" },
          studio17Toggle: { name: "分页" },
          studio17Read: { name: "分页" },
          studio17Limit: { name: 3000 },
          studio20ReadyCount: { n: 2 },
          studio20All: { n: 3 },
          studio20Pending: { n: 2 },
          studio20Confirm: { color: "#ffffff" },
          studio20AlphaNote: { color: "#112233" },
          studio13Origin: { range: "14–15", n: 2 },
          studio13Ratio: { n: 2, total: 3 },
          studio13Scope: { pending: 3, n: 1 },
          studio13Replace: { name: t("studio13Paste"), n: 6 },
          studio14Origin: { range: "12,18–22", lines: 6 },
          studio14Review: { lines: 6, hits: 2, count: 1 },
          studio14Risk: { rows: "12", count: 1 },
          studio14Copied: { lines: 6, count: 1 },
          studio14Saved: { lines: 6, count: 1 },
          studio14Download: { ext: "log" },
          studio21RegionLines: { n: 2 },
          studio21SelectionCount: { n: 8 },
          studio21LayoutTitle: { layout: t("studio21Lines") },
          studio21Letter: { c: "O" },
          studio21Digit: { c: "0" },
        })
      ) {
        const rendered = t(key, values);
        assert.doesNotMatch(rendered, /\{\w+\}/, key);
        for (const name of Object.keys(values)) {
          assert(catalog[key].message.includes("{" + name + "}"), locale + key + name);
          assert(rendered.includes(String(values[name])), locale + key + name);
        }
      }
    }
  } finally {
    i18n.setLocale(previous);
  }
});

Deno.test("Cron、JSON 对比与实体生成、日志使用本地分片，编译样例只进入源码", async () => {
  const modules = await Deno.readTextFile(studio + "shared/modules.js");
  for (
    const [id, folder] of Object.entries({
      "cron.expression": "cron_expression",
      "json.diff": "json_diff",
      "json.entity": "json_entity",
      "log.view": "log_view",
    })
  ) {
    assert.equal(styles[id], "studio/" + folder + "/style.css");
    assert(
      modules.includes(
        '"' + id + '": async (ctx) => mount(ctx, await import("../' + folder + '/index.js"))',
      ),
    );
    for await (const { name } of Deno.readDir(studio + folder)) {
      assert.match(name, /^[a-z0-9_]+\.(js|css)$/);
      const source = await Deno.readTextFile(studio + folder + "/" + name);
      assert.match(source, /^\/[/\*] SPDX-License-Identifier: GPL-3\.0-or-later/);
      assert.doesNotMatch(source, /studio_tests|fixtures\.js|compile\.js/);
    }
  }
  for (const name of ["compile", "fixtures", "index"]) {
    const path = "tests/e2e/studio/08/" + name + ".js";
    assert(isSourceFile(path) && !isRuntimeFile(path));
    const source = await Deno.readTextFile(path);
    assert.doesNotMatch(source, /\/Users\/|keyboard\.insertText\(/);
    assert.deepEqual(auditNetworkLines(path, source).findings, []);
  }
});

Deno.test("图片队列、透明预览和失败隔离的五语文案保留名称与独立计数", async () => {
  const i18n = globalThis.BrowserToolboxI18n;
  const previous = i18n.locale();
  try {
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      i18n.setLocale(locale);
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      for (
        const [suffix, args] of Object.entries({
          QueueActions: {},
          ChooseFill: {},
          AlphaSource: { format: "PNG" },
          AlphaPreview: { color: "#123456" },
          Unchanged: { n: 27 },
          OriginalSize: {},
          AlphaHint: { n: 31, name: "测试$&$1.png" },
          PendingTotal: { n: 17, count: 23 },
          FillAction: {},
          PendingPage: {},
          LargerSkip: {},
          StillReady: { n: 19 },
        })
      ) {
        const key = "studio20" + suffix;
        const text = catalog[key].message;
        const names = Array.from(text.matchAll(/\{(\w+)\}/g), (match) => match[1]);
        assert.deepEqual(names.sort(), Object.keys(args).sort(), locale + key);
        const rendered = t(key, args);
        assert.doesNotMatch(rendered, /\{\w+\}/, key);
        assert.equal(rendered, text.replace(/\{(\w+)\}/g, (_, name) => String(args[name])), key);
      }
    }
  } finally {
    i18n.setLocale(previous);
  }
});

Deno.test("09 五语区分确认差异和待核对，替换单侧时保留文件名及原行信息", async () => {
  const i18n = globalThis.BrowserToolboxI18n;
  const previous = i18n.locale();
  try {
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      i18n.setLocale(locale);
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      const keys = Object.keys(catalog).filter((key) => key.startsWith("studio09"));
      assert.equal(keys.length, 87);
      const values = {
        s: "B",
        other: "A",
        name: "订单$&$1.csv",
        file: "财务.csv",
        n: 3,
        i: 2,
        a: 5,
        b: 4,
        r: 17,
        c: 8,
        format: "CSV",
      };
      for (const key of keys) {
        const expected = catalog[key].message.replace(/\{(\w+)\}/g, (_, name) => {
          assert(Object.hasOwn(values, name), key);
          return String(values[name]);
        });
        assert.equal(t(key, values), expected, locale + key);
      }
      for (const prefix of ["studio09Export", "studio09Copy"]) {
        assert.notEqual(t(prefix, values), t(prefix + "Review", values));
      }
      assert(t("studio09Only", values).includes(values.name));
      assert(t("studio09SourceLine", values).includes("3"));
    }
  } finally {
    i18n.setLocale(previous);
  }
});

Deno.test("10 五语保留同名参数序号、旧值和清理前后数量", async () => {
  const i18n = globalThis.BrowserToolboxI18n;
  const previous = i18n.locale();
  try {
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      i18n.setLocale(locale);
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      assert.equal(Object.keys(catalog).filter((key) => key.startsWith("studio10")).length, 73);
      for (
        const [suffix, args] of Object.entries({
          Check: { count: 1 },
          Duplicate: { n: 2 },
          Renamed: { old: "q$&$1" },
          Changed: { old: "refund$&$1" },
          Count: { total: 5, kept: 4 },
          Cleaned: { n: 1 },
          Summary: { changed: 2, deleted: 1 },
        })
      ) {
        const key = "studio10" + suffix;
        const text = catalog[key].message;
        const names = Array.from(text.matchAll(/\{(\w+)\}/g), (match) => match[1]);
        assert.deepEqual(names.sort(), Object.keys(args).sort(), locale + key);
        assert.equal(
          t(key, args),
          text.replace(/\{(\w+)\}/g, (_, name) => String(args[name])),
          key,
        );
      }
    }
  } finally {
    i18n.setLocale(previous);
  }
});

Deno.test("31 个工具全部可达，34 项目录和 40 个弹窗积木保持原身份", () => {
  const ids = registry.TOOL_IDS;
  const groups = globalThis.BrowserToolboxToolCatalog.entries;
  const spec = globalThis.BrowserToolboxSettingsSchema.POPUP_LAYOUT_SPEC;
  const loader = globalThis.BrowserToolboxToolLoader;
  assert.equal(new Set(ids).size, 31);
  assert.deepEqual(groups.map((group) => group.ids.length), [5, 7, 6, 5, 5, 6]);
  assert.deepEqual(
    groups.flatMap((group) => group.ids).sort(),
    [...ids, "page:tables", "page:images", "page:highlight"].sort(),
  );
  assert.equal(new Set(spec.BLOCK_IDS).size, 40);
  assert.equal(spec.MAX_BLOCKS, 40);
  for (const surface of ["catalog", "popup", "settings"]) {
    assert.deepEqual(registry.list({ surface }).map((tool) => tool.id), ids);
  }
  const selection = registry.list({ source: "selection", surface: "contextMenu" }).map((tool) =>
    tool.id
  );
  assert.equal(selection.length, 22);
  assert.deepEqual(selection.slice(-14), registry.STUDIO_IDS.slice(0, 14));
  for (const id of ids) {
    assert(spec.BLOCK_IDS.includes("tool:" + id), id);
    assert(loader.load(id), id);
    for (const source of ["action", "command", "settings", "selection"]) {
      const result = validateLaunch(new URLSearchParams({ tool: id, source }));
      assert.equal(result.ok, source !== "selection" || selection.includes(id), id + source);
    }
  }
  assert(!registry.isActive("unknown"));
  for (const id of ["link.extract", "color.pick"]) {
    assert.equal(registry.get(id).inputMode, "none");
    assert.equal(registry.get(id).maxInputBytes, 0);
    assert.equal(loader.load(id).studio, true);
  }
});

Deno.test("五语检索与链接、取色、选区确认和字段冲突提示", async () => {
  const i18n = globalThis.BrowserToolboxI18n;
  const previous = i18n.locale();
  try {
    for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es"]) {
      i18n.setLocale(locale);
      const catalog = JSON.parse(await Deno.readTextFile(`_locales/${locale}/messages.json`));
      const search = (query, related = false) =>
        registry.search(query, { localize: (key) => t(key), related }).map(({ id }) => id);
      assert.deepEqual(search("sql"), ["sql.restore", "code.format", "text.batch"]);
      assert.deepEqual(search("sql", true), ["table.convert"]);
      assert.equal(search("links")[0], "link.extract");
      assert.equal(search("rgb")[0], "color.pick");
      assert.equal(search("hex")[0], "color.pick");
      assert.equal(
        i18n.pageMessages("studioPageSource", locale).studioPageSourceConfirmRegion,
        catalog.studioPageSourceConfirmRegion.message,
      );
      for (
        const [key, args] of Object.entries({
          studio07Variants: { groups: 2, key: "id", value: "A", variants: 3, n: 5 },
          studio15Summary: { site: "example", visible: 5, selected: 3, hidden: 2 },
          studio15Retained: { count: 2 },
          studio19Raw: { ratio: "5.997", grade: "AA" },
          studio19Fallback: { count: 3 },
        })
      ) {
        const message = catalog[key].message;
        assert.deepEqual(
          Array.from(message.matchAll(/\{(\w+)\}/g), (m) => m[1]).sort(),
          Object.keys(args).sort(),
        );
        assert.equal(t(key, args), message.replace(/\{(\w+)\}/g, (_, name) => String(args[name])));
      }
    }
  } finally {
    i18n.setLocale(previous);
  }
});
