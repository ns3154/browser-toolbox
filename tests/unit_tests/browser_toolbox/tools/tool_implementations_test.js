import "../../test_helper.js";
import "../../../../lib/browser_toolbox/tools/document_formatters.js";
import "../../../../lib/browser_toolbox/tools/tool_contract.js";
import "../../../../lib/browser_toolbox/tools/tool_registry.js";
import "../../../../pages/tools/tool_runtime.js";
import "../../../../pages/tools/json_tool.js";
import "../../../../pages/tools/diff_tool.js";
import "../../../../pages/tools/codec_tool.js";
import "../../../../pages/tools/time_tool.js";
import "../../../../pages/tools/generator_tools.js";
import "../../../../pages/tools/table_tool.js";
import "../../../../pages/tools/properties_yaml_tool.js";
import "../../../../pages/tools/tool_loader.js";

context("BrowserToolbox local tool implementations", () => {
  should("run the JSON tool through the shared lossless formatter", () => {
    const result = BrowserToolboxJsonTool.run('{"b":1,"a":2,"a":3}', {
      indentSize: 2,
      sortKeys: true,
    });
    assert.isTrue(result.output.indexOf('"a": 2') < result.output.indexOf('"b": 1'));
    assert.isTrue(result.output.includes('"a": 3'));
    assert.equal(1, result.metadata.duplicateKeys);
    const compact = BrowserToolboxJsonTool.run('{"big":9007199254740993,"nested":"{\\"ok\\":true}"}', {
      operation: "compact",
      expandEscaped: true,
    });
    assert.isTrue(compact.output.includes("9007199254740993"));
    assert.isTrue(compact.output.includes('"ok":true'));
    const valid = BrowserToolboxJsonTool.run('{"ok":true}', { operation: "validate" });
    assert.isTrue(valid.metadata.valid);
    const compactViaLoader = BrowserToolboxToolLoader.load("json.format").run({
      input: '{"a": 1}',
      options: { operation: "compact", indent: "2", sortOrder: "original", compact: false },
    });
    assert.equal('{"a":1}', compactViaLoader.output);
  });

  should("格式化未加引号的对象键和行尾反斜杠，同时保留原始数字与重复键", () => {
    const source = '{\\\n  a: 9007199254740993,\\\n  嵌套: { $name: "ok", a: 1, "a": 2 }\\\n}';
    const result = BrowserToolboxJsonTool.run(source);
    assert.equal("ok", JSON.parse(result.output).嵌套.$name);
    assert.isTrue(result.output.includes('"a": 9007199254740993'));
    assert.isTrue(result.output.includes('"嵌套": {'));
    assert.isTrue(result.output.includes('"$name": "ok"'));
    assert.equal(1, result.metadata.duplicateKeys);
    assert.isTrue(result.metadata.normalizedInput);
    assert.equal(source.length, result.metadata.characters);
    assert.equal('{"a":2}', BrowserToolboxJsonTool.run('{\\\r\na:2\\\r\n}', {
      operation: "compact",
    }).output);
    assert.isFalse(BrowserToolboxJsonTool.run('{"a":2}').metadata.normalizedInput);
  });

  should("支持单引号字符串、尾逗号与行块注释，同时保护字符串内注释符与严格校验", () => {
    const source = [
      "// 顶部行注释",
      "{",
      "  /* 块注释 */",
      "  'single-key': 'hello \"world\" \\'ok\\' \\u4e2d',",
      "  url: 'https://example.test/a/*keep*/b', // 行尾注释",
      "  list: [1, 2, /* 尾逗号前注释 */ ],",
      "}",
      "/* 尾部注释 */",
    ].join("\n");
    const result = BrowserToolboxJsonTool.run(source);
    const parsed = JSON.parse(result.output);
    assert.equal('hello "world" \'ok\' 中', parsed["single-key"]);
    assert.equal("https://example.test/a/*keep*/b", parsed.url);
    assert.equal([1, 2], parsed.list);
    assert.isTrue(result.metadata.normalizedInput);
    assert.equal('{"a":1}', BrowserToolboxJsonTool.run("{a: 1,}", { operation: "compact" }).output);
    // 严格校验与直接 parseJsonDocument 仍须拒绝单引号、尾逗号和注释。
    for (const relaxed of ["{'a': 1}", '{"a": 1,}', '{"a": [1,]}', '// note\n{"a": 1}', '/* note */{"a": 1}']) {
      assert.throwsError(() => BrowserToolboxJsonTool.run(relaxed, { operation: "validate" }));
      assert.throwsError(() => BrowserToolboxDocumentFormatters.parseJsonDocument(relaxed));
    }
  });

  should("非标准输入仍需拒绝代码和其他语法错误，严格校验保持不变", () => {
    for (const source of [
      '{a: alert(1)}',
      '{a: 1,,}',
      '[,1]',
      '[1,,]',
      '/* 未闭合注释 {"a": 1}',
      '{a: 1, 1a: 2}',
      '{a: "bad\\q"}',
      "{a: 'bad\\q'}",
      "{a: 'unterminated}",
      '{a: 1\\x}',
    ]) {
      assert.throwsError(() => BrowserToolboxJsonTool.run(source));
    }
    assert.throwsError(() => BrowserToolboxJsonTool.run('{a:2}', { operation: "validate" }));
    assert.throwsError(() => BrowserToolboxDocumentFormatters.parseJsonDocument('{a:2}'));
  });

  should("按所在秒和毫秒转换纪元两侧的 FILETIME", () => {
    for (const [ticks, ms, seconds] of [[-10000001, -1001, -2], [-10000000, -1000, -1],
      [-10000, -1, -1], [-1, -1, -1], [0, 0, 0], [1, 0, 0], [10000, 1, 0]]) {
      const value = String(116444736000000000n + BigInt(ticks));
      assert.equal(ms, BrowserToolboxTimeTool.parseInput(value).milliseconds);
      assert.equal(ms, BrowserToolboxTimeTool.run(value, { mode: "filetimeToLocal" }).metadata.milliseconds);
      assert.equal(String(seconds), BrowserToolboxTimeTool.run(value, { mode: "filetimeToUnix" }).output);
    }
  });

  should("compare text, transform codecs, and convert time values locally", async () => {
    const diff = BrowserToolboxDiffTool.run("same\nold", "same\nnew");
    assert.isTrue(diff.output.includes("- old"));
    assert.isTrue(diff.output.includes("+ new"));
    const encoded = (await BrowserToolboxCodecTool.run("你好", { mode: "base64Encode" })).output;
    assert.equal("你好", (await BrowserToolboxCodecTool.run(encoded, { mode: "base64Decode" })).output);
    const jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjMifQ.signature";
    const decodedJwt = (await BrowserToolboxCodecTool.run(jwt, { mode: "jwtDecode" })).output;
    assert.isTrue(decodedJwt.includes('"sub": "123"'));
    assert.equal("2023-11-14T22:13:20.000Z", BrowserToolboxTimeTool.run("1700000000", {
      mode: "timestampToIso",
    }).output);
    const localMilliseconds = new Date(2023, 10, 14, 22, 13, 20, 123).getTime();
    assert.equal(String(localMilliseconds), BrowserToolboxTimeTool.run("2023-11-14 22:13:20.123", {
      mode: "localToUnixMilliseconds",
    }).output);
    assert.equal("2023-11-14 22:13:20.123", BrowserToolboxTimeTool.run(String(localMilliseconds), {
      mode: "unixMillisecondsToLocal",
    }).output);
    const filetime = BrowserToolboxTimeTool.run(String(localMilliseconds), {
      mode: "unixMillisecondsToFiletime",
    }).output;
    assert.equal("2023-11-14 22:13:20.123", BrowserToolboxTimeTool.run(filetime, {
      mode: "filetimeToLocal",
    }).output);
    let ambiguousIso = false;
    try {
      BrowserToolboxTimeTool.run("2023-11-14T22:13:20", { mode: "isoToUnixSeconds" });
    } catch (_) {
      ambiguousIso = true;
    }
    assert.isTrue(ambiguousIso);
    assert.equal("e4 bd a0 e5 a5 bd", (await BrowserToolboxCodecTool.run("你好", {
      mode: "utf8Encode",
    })).output);
    assert.equal("你好", (await BrowserToolboxCodecTool.run("e4 bd a0 e5 a5 bd", {
      mode: "utf8Decode",
    })).output);
    assert.equal("900150983cd24fb0d6963f7d28e17f72", (await BrowserToolboxCodecTool.run("abc", {
      mode: "md5",
    })).output);
    assert.equal("a9993e364706816aba3e25717850c26c9cd0d89d", (await BrowserToolboxCodecTool.run("abc", {
      mode: "sha1",
    })).output);
    if (globalThis.CompressionStream && globalThis.DecompressionStream) {
      const packed = (await BrowserToolboxCodecTool.run("本地 gzip", { mode: "gzipCompress" })).output;
      assert.equal("本地 gzip", (await BrowserToolboxCodecTool.run(packed, {
        mode: "gzipDecompress",
      })).output);
    }
  });

  should("generate cryptographically random identifiers and passwords", () => {
    const ids = BrowserToolboxGeneratorTools.generateId({ mode: "uuid", count: 2 }).output;
    assert.equal(2, ids.split("\n").length);
    assert.isTrue(/^[0-9a-f-]+$/i.test(ids.split("\n")[0]));
    const password = BrowserToolboxGeneratorTools.generatePassword({ length: 24, symbols: false });
    assert.equal(24, password.output.length);
    assert.isTrue(/^[0-9A-Za-z]+$/.test(password.output));
    assert.equal(57, password.metadata.charsetSize);
    assert.equal(79, BrowserToolboxGeneratorTools.generatePassword({ length: 64 }).metadata.charsetSize);
    assert.equal(20, BrowserToolboxGeneratorTools.generateId({ count: 20 }).output.split("\n").length);
  });

  should("自动识别时间格式并保留 FILETIME 精度，手动模式支持纪元与短时间戳", () => {
    const { parseInput } = BrowserToolboxTimeTool;
    const seconds = parseInput("1795149000");
    assert.equal("seconds", seconds.kind);
    assert.equal(1795149000000, seconds.milliseconds);
    assert.equal("milliseconds", parseInput("1795149000000").kind);
    assert.equal("iso", parseInput("2026-11-20T04:30:00Z").kind);
    assert.equal("local", parseInput("2026-11-20 12:30:00").kind);
    const precise = BigInt(seconds.filetime) + 5n;
    assert.equal(String(precise), parseInput(String(precise)).filetime);
    assert.equal("1601-01-01T00:00:00.000Z", new Date(parseInput("0", "filetime").milliseconds).toISOString());
    assert.equal(1000, parseInput("1", "seconds").milliseconds);
    assert.throwsError(() => parseInput("2026-02-30T00:00:00Z"));
  });

  should("ULID 的十个随机字节恰好写满十六个 Base32 字符", () => {
    const lengths = [];
    stub(crypto, "getRandomValues", (bytes) => {
      lengths.push(bytes.length);
      return bytes.fill(255);
    });
    stub(Date, "now", () => 0);
    assert.equal("0000000000ZZZZZZZZZZZZZZZZ", BrowserToolboxGeneratorTools.ulid());
    assert.equal([10], lengths);
  });

  should("十进制时间戳在毫秒和 FILETIME 边界保持精度", () => {
    const { parseInput, run } = BrowserToolboxTimeTool;
    for (const [input, expected] of [
      ["1.001", 1001], ["1073741824.001", 1073741824001], ["-1.001", -1001],
      ["-0.0009", -1], ["+1.9999999", 1999],
    ]) {
      assert.equal(expected, parseInput(input, "seconds").milliseconds);
      assert.equal(new Date(expected).toISOString(), run(input, { mode: "unixSecondsToIso" }).output);
    }
    assert.equal(8640000000000000, parseInput("8640000000000.000", "seconds").milliseconds);
    assert.throwsError(() => parseInput("8640000000000.001", "seconds"));
    assert.equal(1234567890123, parseInput("1234567890123.99999", "milliseconds").milliseconds);
    assert.equal("116444736010010001", run("1.0010001", { mode: "unixToFiletime" }).output);
    assert.equal("116444735999989999", run("-1.0001", { mode: "unixMillisecondsToFiletime" }).output);
  });

  should("时间工作台直接从 Unix 秒或毫秒保留正负 100 纳秒刻度", () => {
    const { parseInput } = BrowserToolboxTimeTool;
    for (const [mode, input, ticks] of [
      ["seconds", "1.0000001", "116444736010000001"],
      ["seconds", "-0.0000001", "116444735999999999"],
      ["milliseconds", "-0.00019", "116444735999999999"],
      ["milliseconds", "1770000000123.4567", "134144736001234567"],
    ]) {
      const parsed = parseInput(input, mode);
      assert.equal(ticks, parsed.filetime);
      assert.equal(parseInput(ticks, "filetime").milliseconds, parsed.milliseconds);
    }
    for (const [mode, input] of [["unixSecondsToIso", "-0.0000001"], ["unixMillisecondsToIso", "-0.0001"]]) {
      assert.equal("1969-12-31T23:59:59.999Z", BrowserToolboxTimeTool.run(input, { mode }).output);
    }
  });

  should("ISO 秒的小数按 100 纳秒换算，支持时区偏移及纪元前的瞬间", () => {
    const { parseInput } = BrowserToolboxTimeTool;
    for (const [input, seconds] of [
      ["1970-01-01T00:00:01.0000001Z", "1.0000001"],
      ["1970-01-01T05:30:01.123456789+05:30", "1.1234567"],
      ["1969-12-31T23:59:59.9999999Z", "-0.0000001"],
      ["1969-12-31T23:00:00.0001-0100", "0.0001"],
      ["1969-12-31T24:00:00.0000000Z", "0"],
    ]) {
      const actual = parseInput(input);
      const expected = parseInput(seconds, "seconds");
      assert.equal(expected.filetime, actual.filetime);
      assert.equal(expected.milliseconds, actual.milliseconds);
    }
    assert.throwsError(() => parseInput("1969-12-31T24:00:00.0000001Z"));
  });

  should("XML 保留字段回车并拒绝 XML 1.0 无法表示的字符", () => {
    for (const mode of ["csvToXml", "tsvToXml"]) {
      const { output } = BrowserToolboxTableTool.run('field\n"甲\r\n乙\r😀&"', { mode });
      assert.isTrue(output.includes("<field>甲&#13;\n乙&#13;😀&amp;</field>"));
      for (const invalid of ["\u0000", "\u000B", "\uD800", "\uFFFE"]) {
        let code;
        try { BrowserToolboxTableTool.run("field\none" + invalid, { mode }); }
        catch (error) { code = error.messageKey; }
        assert.equal("toolTableInvalidXmlCharacter", code);
      }
    }
  });

  should("保留 JSON 语法错误的实际行列号", () => {
    let position;
    try {
      BrowserToolboxJsonTool.run(' {\n  "a": "bad\\q"\n}');
    } catch (error) {
      position = [error.line, error.column];
    }
    assert.equal([2, 13], position);
  });

  should("MySQL 导出要求至少一条数据行，保留空字段和零值", () => {
    const table = BrowserToolboxTableTool;
    for (const [header, mode] of [["name,age", "csvToMysql"], ["name\tage\r\n", "tsvToMysql"]]) {
      let errorKey;
      try {
        table.run(header, { mode });
      } catch (error) {
        errorKey = error.messageKey;
      }
      assert.equal("toolTableNoDataRows", errorKey);
    }
    assert.isTrue(table.run("name,age\n,0", { mode: "csvToMysql" }).output.includes("(NULL, '0')"));
    assert.equal([], JSON.parse(table.run("name,age", { mode: "csvToJson" }).output));
    for (const [delimiter, mode] of [[",", "csvToMysql"], ["\t", "tsvToMysql"]]) {
      const source = `id${delimiter}note\n1${delimiter}""\n2${delimiter}\n3`;
      const values = (options) => table.run(source, { mode, ...options }).output.split("\nVALUES\n")[1];
      assert.equal("('1', NULL),\n('2', NULL),\n('3', NULL);", values({}));
      assert.equal("('1', ''),\n('2', ''),\n('3', NULL);", values({ preserveEmptyStrings: true }));
    }
  });

  should("PHP 导出保留 CSV 与 TSV 字段中的换行和转义字符", () => {
    const expected = [
      "<?php",
      "return [",
      "  [",
      "    'name' => 'Ana',",
      String.raw`    "多行\r\n表头" => "first\r\nsecond\nthird\rfourth \"双引号\" '单引号' \\n \$name",`,
      "  ],",
      "];",
      "",
    ].join("\n");
    for (const [delimiter, mode] of [[",", "csvToPhp"], ["\t", "tsvToPhp"]]) {
      const source = `name${delimiter}"多行\r\n表头"\r\nAna${delimiter}"first\r\nsecond\nthird\rfourth ""双引号"" '单引号' \\n $name"`;
      assert.equal(expected, BrowserToolboxTableTool.run(source, { mode }).output);
    }
  });

  should("Markdown 将 CSV 单元格内的不同换行符都转成单元格内换行", () => {
    const source = 'name,note\r\nAna,"first\r\nsecond\rthird\nfourth"';
    const { output } = BrowserToolboxTableTool.run(source, { mode: "csvToMarkdown" });
    assert.equal("| name | note |\n| --- | --- |\n| Ana | first<br>second<br>third<br>fourth |", output);
  });

  should("表格补齐列数时也遵守单元格上限", () => {
    const table = BrowserToolboxTableTool;
    const source = "name\n" + "value\n".repeat(999) + ",".repeat(499);
    for (const target of ["Markdown", "Json", "Xml", "Mysql", "Php"]) {
      let errorKey;
      try {
        table.run(source, { mode: `csvTo${target}` });
      } catch (error) {
        errorKey = error.messageKey;
      }
      assert.equal("toolTableLimit", errorKey);
    }
    assert.equal(1001, table.run(source, { mode: "csvToTsv" }).metadata.rows);
    assert.equal([{ name: "value", column_2: "" }, { name: "", column_2: "ok" }],
      JSON.parse(table.run("name\nvalue\n,ok", { mode: "csvToJson" }).output));
  });

  should("CSV 与 TSV 互转保留首字段的 BOM 字符和最后的空字段行", () => {
    const table = BrowserToolboxTableTool;
    const source = '"\uFEFFname"\nvalue\n""';
    for (const [mode, delimiter] of [["csvToTsv", "\t"], ["tsvToCsv", ","]]) {
      const { output } = table.run(source, { mode });
      assert.equal([["\uFEFFname"], ["value"], [""]], table.parseDelimited(output, delimiter));
    }
    assert.equal("name\nvalue", table.run("name\nvalue\n", { mode: "csvToTsv" }).output);
  });

  should("重复表头后的实际输出仍遵守 10 MiB 大小限制", () => {
    const table = BrowserToolboxTableTool;
    const header = "h".repeat(64000);
    const source = `${header}\n${"value\n".repeat(200)}`;
    for (const target of ["Json", "Xml", "Php"]) {
      let errorKey;
      try {
        table.run(source, { mode: `csvTo${target}` });
      } catch (error) {
        errorKey = error.messageKey;
      }
      assert.equal("toolCodecOutputTooLarge", errorKey);
    }
    assert.isTrue(table.run(source, { mode: "csvToMarkdown" }).output.startsWith(`| ${header} |`));
    const multibyte = `${"表".repeat(32000)}\n${"value\n".repeat(120)}`;
    assert.throwsError(() => table.run(multibyte, { mode: "csvToJson" }));
    const expected = JSON.stringify([{ name: "first" }, { name: "second" }], null, 2);
    assert.equal(expected, table.run("name\nfirst\nsecond", { mode: "csvToJson" }).output);
  });

  should("parse quoted tables and expose every implementation through the static loader", () => {
    const table = BrowserToolboxTableTool.run('name,note\n"A","x,y"', {
      mode: "csvToMarkdown",
    });
    assert.isTrue(table.output.includes("x,y"));
    const tsv = BrowserToolboxTableTool.run("name\tnote\n\"A\"\t\"line 1\nline 2\"", {
      mode: "tsvToCsv",
    });
    assert.isTrue(tsv.output.includes('"line 1\nline 2"'));
    const json = BrowserToolboxTableTool.run("name,note\nA,ok", { mode: "csvToJson" });
    assert.equal("A", JSON.parse(json.output)[0].name);
    const duplicateHeaders = BrowserToolboxTableTool.run("a,a\n1,2", { mode: "csvToJson" });
    assert.equal({ a: "1", a_2: "2" }, JSON.parse(duplicateHeaders.output)[0]);
    const collidingHeaders = BrowserToolboxTableTool.run("a,a_2,a,a,a_3\n1,2,3,4,5", { mode: "csvToJson" });
    assert.equal({ a: "1", a_2: "2", a_3: "3", a_4: "4", a_3_2: "5" },
      JSON.parse(collidingHeaders.output)[0]);
    const formula = BrowserToolboxTableTool.run("name\n=SUM(A1)", { mode: "csvToTsv" });
    assert.equal(1, formula.metadata.formulaCells);
    const preview = BrowserToolboxTableTool.run('name\tnote\nA\t"line 1\nline 2"', {
      mode: "tsvToCsv", includePreview: true,
    });
    assert.equal([["name", "note"], ["A", "line 1\nline 2"]], preview.preview);
    let malformed = false;
    try {
      BrowserToolboxTableTool.parseDelimited('name,note\n"bad"x,value', ",");
    } catch (_) {
      malformed = true;
    }
    assert.isTrue(malformed);
    for (const id of BrowserToolboxToolRegistry.TOOL_IDS) {
      assert.isTrue(Boolean(BrowserToolboxToolLoader.load(id)));
    }
  });

  should("静态加载器完整保留旧入口，专用视图只能调度同名工厂", () => {
    const original = [
      "json.format", "config.convert", "text.diff", "codec.transform", "time.convert",
      "id.generate", "password.generate", "table.convert", "page.markdown", "qr.code",
    ];
    for (const id of original) assert.isTrue(Boolean(BrowserToolboxToolLoader.load(id)));
    assert.equal([...BrowserToolboxToolRegistry.TOOL_IDS].sort(), Object.keys(BrowserToolboxToolLoader.LOADERS).sort());
    for (const id of BrowserToolboxToolRegistry.TOOL_IDS.filter((value) => !original.includes(value))) {
      const view = BrowserToolboxToolLoader.load(id);
      assert.isTrue(view.studio);
      assert.equal(id, view.mount({id}, { [id]: (ctx) => ctx.id }));
    }
    for (const id of ["constructor", "__proto__", "../01/index.js", "unknown.tool"]) {
      let rejected = false;
      try { BrowserToolboxToolLoader.load(id); } catch (_) { rejected = true; }
      assert.isTrue(rejected);
    }
  });
});
