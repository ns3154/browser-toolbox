// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import "../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../pages/tools/codec_tool.js";
import "../../../pages/tools/time_tool.js";
import "../../../lib/browser_toolbox/tools/smart_selection.js";

const core = globalThis.BrowserToolboxSmartSelectionCore;
const output = (analysis, id) => analysis.results.find((item) => item.id === id)?.value;

Deno.test("跨页查询只自动处理短单行原文，复杂内容确认且超限不截断", () => {
  for (
    const [raw, query] of [
      ["  免费额度  ", "免费额度"],
      ["HTTP 429", "HTTP 429"],
      ["[429]", "[429]"],
      ["ERR_CONNECTION_RESET", "ERR_CONNECTION_RESET"],
      ["C++", "C++"],
    ]
  ) {
    assert.deepEqual(core.classifyLocalSearch(raw), { mode: "auto", query });
  }
  for (
    const raw of [
      '{"a":1}',
      "<html>text</html>",
      "https://example.test/a",
      "example.test/path",
      "%E4%B8%AD",
      "\\u4e2d",
      "hello\\q",
      "value%ZZ",
      "mailto:user@example.test",
      "[429",
      "429]",
      "字符\ufffd示例",
      "字符\u0000示例",
      "SGVsbG8=",
      "key=value",
      "a\tb",
      "first\nsecond",
      "word\n",
      "文".repeat(129),
    ]
  ) {
    assert.deepEqual(core.classifyLocalSearch(raw), { mode: "confirm", query: raw.trim() });
  }
  for (
    const raw of ["", " \n ", "字".repeat(513), "😀".repeat(513), "\ud800", "password=secretvalue"]
  ) {
    assert.deepEqual(core.classifyLocalSearch(raw), { mode: "blocked" });
  }
  const edge = "😀".repeat(512);
  assert.deepEqual(core.classifyLocalSearch(" ".repeat(4100) + "password%3Dsecretvalue"), {
    mode: "blocked",
  });
  assert.deepEqual(core.classifyLocalSearch(edge), { mode: "confirm", query: edge });
  assert.deepEqual(core.classifyLocalSearch("😀".repeat(128)), {
    mode: "auto",
    query: "😀".repeat(128),
  });
});

Deno.test("时间戳是候选并精确处理完整十位和十三位范围", async () => {
  for (
    const [input, expected, unit] of [
      ["1767225600", "2026-01-01T00:00:00.000Z", "seconds"],
      ["1767225600000", "2026-01-01T00:00:00.000Z", "milliseconds"],
      ["9999999999", "2286-11-20T17:46:39.000Z", "seconds"],
      ["9999999999999", "2286-11-20T17:46:39.999Z", "milliseconds"],
      ["0000000000", "1970-01-01T00:00:00.000Z", "seconds"],
    ]
  ) {
    const r = await core.analyze(`  ${input}\n`);
    assert.equal(r.kind, "timestamp");
    assert.equal(r.unit, unit);
    assert.equal(output(r, "utc"), expected);
    assert.match(output(r, "localTime"), /UTC[+-]\d{2}:\d{2}/);
  }
  for (const input of ["429", "00123", "17672256000", "1.767225600e9", "1767225600 1767225600"]) {
    assert.equal((await core.analyze(input)).kind, "text");
  }
});

Deno.test("日期逐字段校验；无时区需选择，夏令时重复或缺失不猜", async () => {
  assert.equal((await core.analyze("2026-01-01 08:00:00")).status, "needsTimeZone");
  const shanghai = await core.analyze("2026-01-01 08:00:00", { timeZone: "Asia/Shanghai" });
  assert.equal(output(shanghai, "utc"), "2026-01-01T00:00:00.000Z");
  assert.equal(
    output(await core.analyze("2024-02-29T05:30:00+05:30"), "utc"),
    "2024-02-29T00:00:00.000Z",
  );
  assert.equal(
    output(await core.analyze("9999-12-31T23:59:59Z"), "utc"),
    "9999-12-31T23:59:59.000Z",
  );
  assert.equal((await core.analyze("2026-01-01T00:00:00-00:00")).status, "needsTimeZone");
  for (
    const invalid of [
      "2025-02-29T00:00:00Z",
      "2024-02-30",
      "2026-13-01",
      "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:60Z",
      "2026-01-01T00:00:00+24:00",
      "2026/01/01",
    ]
  ) {
    assert.equal((await core.analyze(invalid)).kind, "text");
  }
  assert.equal(
    (await core.analyze("2024-03-10 02:30:00", { timeZone: "America/New_York" })).status,
    "invalidTime",
  );
  assert.equal(
    (await core.analyze("2024-11-03 01:30:00", { timeZone: "America/New_York" })).status,
    "ambiguousTime",
  );
  assert.equal(
    (await core.analyze("2024-04-07 01:45:00", { timeZone: "Australia/Lord_Howe" })).status,
    "ambiguousTime",
  );
  assert.equal(
    (await core.analyze("2024-10-06 02:15:00", { timeZone: "Australia/Lord_Howe" })).status,
    "invalidTime",
  );
  assert.equal(
    (await core.analyze("2011-12-30 12:00:00", { timeZone: "Pacific/Apia" })).status,
    "invalidTime",
  );
  assert.equal(
    output(await core.analyze("2024-11-03 03:30:00", { timeZone: "America/New_York" }), "utc"),
    "2024-11-03T08:30:00.000Z",
  );
  assert.equal((await core.analyze("2026-01-01", { timeZone: "Bad/Zone" })).status, "invalidTime");
  if (Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Shanghai") {
    const historical = await core.analyze("1800-01-01T00:00:00Z");
    assert.match(output(historical, "localTime"), /UTC\+08:05:43/);
  }
});

Deno.test("JSON 严格解析，格式化和压缩保留重复键、数值原词、键序及转义", async () => {
  const raw = ' { "a":9007199254740993123,"a":1.0,"escaped":"\\u4e2d","exp":1e+5 } ';
  const r = await core.analyze(raw);
  assert.equal(r.kind, "json");
  assert.equal(
    output(r, "jsonCompact"),
    '{"a":9007199254740993123,"a":1.0,"escaped":"\\u4e2d","exp":1e+5}',
  );
  const formatted = output(r, "jsonFormatted");
  assert.match(formatted, /"a": 9007199254740993123/);
  assert.match(formatted, /"a": 1\.0/);
  assert.match(formatted, /\\u4e2d/);
  for (const invalid of ['{"a":1,}', '{"a":1} trailing', "[1] [2]", '{/*c*/"a":1}', "{a:1}"]) {
    const rejected = await core.analyze(invalid);
    assert.equal(rejected.kind, "text");
    assert.deepEqual(rejected.results, []);
    assert.deepEqual(rejected.toolIds, ["json.format"]);
  }
});

Deno.test("JSON 深度、节点、格式化输出与 UTF-8 预算不截断", async () => {
  const allowed = "[".repeat(32) + "0" + "]".repeat(32);
  assert.equal((await core.analyze(allowed)).status, "ok");
  const tooDeep = "[".repeat(33) + "0" + "]".repeat(33);
  assert.equal((await core.analyze(tooDeep)).status, "recognitionLimit");
  assert.deepEqual((await core.analyze(tooDeep)).results, []);
  const maxNodes = `[${Array(2047).fill("0").join(",")}]`;
  const edge = await core.analyze(maxNodes);
  assert.equal(edge.bytes, 4095);
  assert.equal(edge.kind, "json");
  assert.equal(output(edge, "jsonCompact"), maxNodes);
  const nestedOutput = "[".repeat(30) + Array(300).fill("0").join(",") + "]".repeat(30);
  const large = await core.analyze(nestedOutput);
  assert.equal(large.status, "outputLimit");
  assert.deepEqual(large.results, []);
  const overRecognition = await core.analyze("汉".repeat(1366));
  assert.equal(overRecognition.bytes, 4098);
  assert.equal(overRecognition.status, "recognitionLimit");
  assert.deepEqual(overRecognition.results, []);
  const largeBase64 = await core.analyze(btoa("ordinary printable sample ".repeat(250)));
  assert.equal(largeBase64.status, "recognitionLimit");
  assert.deepEqual(largeBase64.toolIds, ["codec.transform"]);
  assert.deepEqual(largeBase64.results, []);
  const limit = await core.analyze("a".repeat(65536));
  assert.equal(limit.bytes, 65536);
  assert.equal(limit.sensitive, false);
  assert.equal(limit.status, "recognitionLimit");
  const excessive = await core.analyze("a".repeat(65537));
  assert.equal(excessive.status, "tooLarge");
  assert.deepEqual(excessive.results, []);
  assert.equal(excessive.stats, null);
});

Deno.test("百分号和 Unicode 只接受完整合法转义且不递归", async () => {
  assert.equal(output(await core.analyze("%E4%B8%AD%E6%96%87"), "decoded"), "中文");
  assert.equal(output(await core.analyze("a%20+b"), "decoded"), "a +b");
  assert.equal(output(await core.analyze("%2520"), "decoded"), "%20");
  assert.equal(output(await core.analyze("\\u4e2d\\u6587"), "decoded"), "中文");
  assert.equal(output(await core.analyze("\\ud83d\\ude00"), "decoded"), "😀");
  for (
    const invalid of [
      "%E4%B8",
      "%E4%B8%AD%ZZ",
      "\\u4e2",
      "\\ud83d",
      "\\ude00",
      "\\u{110000}",
      "%20\\uZZZZ",
      "\\u4e2d%ZZ",
      "%20\\u4e2d",
    ]
  ) {
    const r = await core.analyze(invalid);
    assert.equal(r.kind, "text");
    assert.deepEqual(r.results, []);
  }
});

Deno.test("完整网址优先，解码需明确选择且保持原地址不访问", async () => {
  const input = "https://example.org/a%20b?x=1";
  const candidate = await core.analyze(input);
  assert.equal(candidate.kind, "url");
  assert.deepEqual(candidate.results, []);
  const confirmed = await core.analyze(input, { confirmUrlDecode: true });
  assert.equal(output(confirmed, "decoded"), "https://example.org/a b?x=1");
  assert.equal((await core.analyze("https://example.org/100%25")).sensitive, false);
});

Deno.test("Base64 是需确认的候选，编码规范、严格 UTF-8 和可读性都须通过", async () => {
  const candidate = await core.analyze("SGVsbG8=");
  assert.equal(candidate.kind, "base64");
  assert.deepEqual(candidate.results, []);
  assert.equal(output(await core.analyze("SGVsbG8=", { confirmBase64: true }), "decoded"), "Hello");
  for (const invalid of ["Hello", "dGVzdA", "Zh==", "/w==", "AA==", "SGVsbG8==="]) {
    assert.equal((await core.analyze(invalid)).kind, "text");
  }
  const ordinary = btoa(
    "A long ordinary English sentence with spaces and punctuation. A second sentence makes it longer.",
  );
  const r = await core.analyze(ordinary);
  assert.equal(r.sensitive, false);
  assert.equal(r.kind, "base64");
});

Deno.test("带明确凭据标志或编码后暴露凭据时只保留原文动作", async () => {
  const samples = [
    "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----",
    `sk-proj-${"A".repeat(32)}`,
    "password=synthetic-value",
    "https://example.org/path?token=synthetic-value",
    "https://example.org/path?accessToken=synthetic-value",
    "https://example.org/path?clientSecret=synthetic-value",
    "https://example.org/path#sig=synthetic-value",
    "https://example.org/token/synthetic-value",
    "%74%6F%6B%65%6E%3Dsynthetic-value",
    "\\u0074oken=synthetic-value",
    btoa("token=synthetic-value"),
    btoa("https://example.org/path?signature=synthetic-value"),
  ];
  for (const sample of samples) {
    assert.equal(core.isSensitive(sample), true, "应识别合成敏感样例");
    const r = await core.analyze(sample, { confirmBase64: true, confirmUrlDecode: true });
    assert.equal(r.sensitive, true, "应降级合成敏感样例");
    assert.equal(r.kind, "text");
    assert.deepEqual(r.results, []);
    assert.deepEqual(r.toolIds, []);
  }
  assert.equal(core.isSensitive("ordinary".repeat(2500)), false);
});

Deno.test("统计原始字素及行数，缺少 Segmenter 时标明码点回退", async () => {
  const sample = " A👨‍👩‍👧‍👦e\u0301\r\n汉 ";
  const normal = await core.analyze(sample);
  assert.equal(normal.stats.unit, "grapheme");
  assert.equal(normal.stats.count, 7);
  assert.equal(normal.stats.lines, 2);
  assert.equal(normal.bytes, new TextEncoder().encode(sample).length);
  const old = Intl.Segmenter;
  try {
    Intl.Segmenter = undefined;
    const fallback = await core.analyze(sample);
    assert.equal(fallback.stats.unit, "codePoint");
    assert.equal(fallback.stats.count, Array.from(sample).length);
    assert.equal(fallback.stats.lines, 2);
  } finally {
    Intl.Segmenter = old;
  }
});

Deno.test("转换器缺失时不伪造结果，敏感检测仍可独立调用", async () => {
  const saved = globalThis.BrowserToolboxDocumentFormatters;
  try {
    globalThis.BrowserToolboxDocumentFormatters = undefined;
    const r = await core.analyze('{"a":1}');
    assert.equal(r.status, "unavailable");
    assert.deepEqual(r.results, []);
    assert.equal(core.isSensitive("token=synthetic-value"), true);
  } finally {
    globalThis.BrowserToolboxDocumentFormatters = saved;
  }
});
