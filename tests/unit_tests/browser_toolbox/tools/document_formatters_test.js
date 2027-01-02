import "../../test_helper.js";
import "../../../../lib/browser_toolbox/tools/document_formatters.js";

context("BrowserToolbox document formatters", () => {
  const api = () => BrowserToolboxDocumentFormatters;

  should("detect only direct raw-document MIME types or known text extensions", () => {
    assert.equal("json", api().detectDocument({ contentType: "application/json" }));
    assert.equal("xml", api().detectDocument({ contentType: "text/xml; charset=utf-8" }));
    assert.equal(
      "javascript",
      api().detectDocument({
        contentType: "text/plain",
        url: "browser-toolbox://local/app.js",
      }),
    );
    assert.equal(
      null,
      api().detectDocument({
        contentType: "text/html",
        url: "browser-toolbox://local/app.json",
      }),
    );
    assert.equal(
      null,
      api().detectDocument({ contentType: "text/plain", url: "https://example.test/" }),
    );
    assert.equal("json", api().detectDocument({
      contentType: "application/problem+json",
      source: "not parsed here",
    }));
    assert.equal("xml", api().detectDocument({
      contentType: "application/feed+xml",
      source: "not parsed here",
    }));
    assert.equal("javascript", api().detectDocument({
      contentType: "text/javascript",
      source: "not parsed here",
    }));
    assert.equal("java", api().detectDocument({
      contentType: "text/x-java-source",
      source: "not parsed here",
    }));
    assert.equal(null, api().detectDocument({
      contentType: "application/octet-stream",
      url: "https://example.test/App.java",
      source: "class App {}",
    }));
    assert.equal(null, api().detectDocument({
      contentType: "text/plain",
      url: "https://example.test/looks.json",
      source: "{broken",
    }));
  });

  should("format JSON without losing duplicate keys or number text", () => {
    const source = '{"z":1.2300,"a":{"n":2},"a":3}';
    const result = api().formatJsonDocument(source, { indentSize: 2 });
    assert.isTrue(result.formatted.includes("1.2300"));
    assert.isTrue(result.formatted.includes('"a": {'));
    assert.equal(4, result.metadata.keys);
    assert.equal(1, result.metadata.duplicateKeys);
    assert.equal(3, result.metadata.numbers);
    const sorted = api().formatJsonDocument('{"😀":1,"a":2}', { sortKeys: true });
    assert.isTrue(sorted.formatted.indexOf('"a"') < sorted.formatted.indexOf('"😀"'));
    const collapsed = api().formatJsonDocument(source, { collapseDepth: 1 });
    assert.isTrue(collapsed.formatted.includes("{…}"));
    assert.equal(1, api().formatJsonDocument("9007199254740993", {}).metadata.unsafeNumbers);
    assert.equal("object", api().formatJsonDocument(source, {}).metadata.rootType);
  });

  should("repair common mojibake only when the transformation is reversible", () => {
    const broken = api().repairMojibake('{"name":"cafÃ©"}');
    assert.isTrue(broken.changed);
    assert.equal('{"name":"café"}', broken.value);
    assert.isFalse(api().repairMojibake('{"name":"中文"}').changed);
  });

  should("format XML while retaining declaration, comments, CDATA, and attributes", () => {
    const source =
      '<?xml version="1.0"?><root a="x"><!-- keep --><item><![CDATA[a < b]]></item></root>';
    const result = api().formatXmlDocument(source);
    assert.isTrue(result.formatted.includes('<?xml version="1.0"?>'));
    assert.isTrue(result.formatted.includes("<!-- keep -->"));
    assert.isTrue(result.formatted.includes("<![CDATA[a < b]]>"));
    assert.isTrue(result.formatted.includes('<root a="x">'));
    let failed = false;
    try {
      api().formatXmlDocument("<root><item></root>");
    } catch (_) {
      failed = true;
    }
    assert.isTrue(failed);
    const doctype = api().formatXmlDocument(
      '<!DOCTYPE root [<!ENTITY x ">">]><root><value>&amp;</value></root>',
    );
    assert.isTrue(doctype.formatted.includes("<!DOCTYPE root [<!ENTITY x \">\">]>"));
    const text = api().formatXmlDocument("<root>  hello  </root>");
    assert.isTrue(text.formatted.includes(">  hello  </root>"));
    let tooDeep = false;
    try {
      api().formatXmlDocument("<a><b><c/></b></a>", { maxDepth: 2 });
    } catch (_) {
      tooDeep = true;
    }
    assert.isTrue(tooDeep);
    let multipleRoots = false;
    try {
      api().formatXmlDocument("<a/><b/>");
    } catch (_) {
      multipleRoots = true;
    }
    assert.isTrue(multipleRoots);
  });

  should("保留 XML 混合正文和声明保留空白的子树，只在结构区域缩进", () => {
    const paragraphs = [
      '<p xml:space="preserve">   </p>',
      "<组 xml:space = 'preserve'>\n <子/>  <子/>\t</组>",
      "<p>你好<b>世界</b>！</p>",
      "<p><b>你好</b>，世界</p>",
      "<p><b>甲</b> <b>乙</b></p>",
      "<p>\u00a0<!-- 注释 -->\u00a0</p>",
      "<p><![CDATA[ 文本 ]]><b/></p>",
    ];
    for (const paragraph of paragraphs) {
      const output = api().formatDocument(`<root>${paragraph}<empty/></root>`, "xml").formatted;
      assert.equal(`<root>\n  ${paragraph}\n  <empty/>\n</root>`, output);
    }
    const attribute = `<root note=" xml:space='preserve' " xml:space="default">`;
    assert.equal(`${attribute}\n  <child/>\n</root>`, api().formatXmlDocument(`${attribute}<child/></root>`).formatted);
    assert.equal("<root/>", api().formatXmlDocument("\uFEFF<root/>").formatted);
    assert.throwsError(() => api().formatXmlDocument('<root xml:space="preserve"><a></root>'));
  });

  should("保留 XML 正文标签之间的换行、空行和缩进", () => {
    const paragraph = "<p><b>左</b>\n\n        <i>右</i></p>";
    assert.equal(paragraph, api().formatXmlDocument(paragraph).formatted);
    const nested = '<p xml:space="default"><b>甲</b>\r\n\t<i>乙</i></p>';
    assert.equal(
      `<root>\n    ${nested}\n    <empty/>\n</root>`,
      api().formatXmlDocument(`<root>${nested}<empty/></root>`, { indentSize: 4 }).formatted,
    );
  });

  should("indent CSS, JavaScript, and Java without rewriting string contents", () => {
    const css = api().formatCodeDocument('.a{content:"}";color:red}', "css");
    assert.isTrue(css.formatted.includes('content:"}";'));
    assert.isTrue(css.metadata.unminified);
    assert.equal('.a {\n  content:"}";\n  color:red\n}', css.formatted);
    const javascript = api().formatCodeDocument('function f(){const x="}";return x}', "javascript");
    assert.isTrue(javascript.formatted.includes('const x="}";'));
    assert.isTrue(javascript.metadata.unminified);
    assert.equal('function f() {\n  const x="}";\n  return x\n}', javascript.formatted);
    const java = api().formatCodeDocument('class A{String value="}";}', "java");
    assert.isTrue(java.formatted.includes('String value="}";'));
    assert.isTrue(java.metadata.unminified);
    assert.equal('class A {\n  String value="}";\n}', java.formatted);
    const complexJavaScript = api().formatCodeDocument(
      'const re=/[{}]/g; const text=`${re}`;',
      "javascript",
    );
    assert.equal(false, complexJavaScript.metadata.conservative);
    assert.equal(true, complexJavaScript.metadata.unminified);
    assert.equal('const re=/[{}]/g;\nconst text=`${re}`;', complexJavaScript.formatted);
    assert.equal('class A { String text = """{ }"""; }', api().formatCodeDocument(
      'class A { String text = """{ }"""; }',
      "java",
    ).formatted);
    assert.equal("css", api().adapterFor("css").id);
    assert.equal("java", api().adapterFor("java").id);
  });

  should("CSS 转义的标点、十六进制终止空格和括号不被拆分", () => {
    for (const selector of [".card\\ \n.child", ".cell\\3b \n.child", ".cell\\3b\n.child"]) {
      const source = selector + "{color:red}";
      assert.equal(source, api().formatCodeDocument(source, "css").formatted);
    }
    for (const selector of [".card\\;active", ".box\\}end", ".cell\\3b active", ".this\\:hover"]) {
      const result = api().formatCodeDocument(selector + "{color:red}.other{color:blue}", "css");
      assert.isTrue(result.formatted.startsWith(selector + " {"));
    }
  });

  should("CSS 在逗号和左括号后保留完整的数据 URL", () => {
    const url = "url(data:image/gif;base64,R0lGODlhAQABAAAAACw=)";
    for (const value of ["linear-gradient(white,black)," + url, "image-set(" + url + " 1x)"]) {
      const { formatted } = api().formatCodeDocument(".icon{background-image:" + value + ";}", "css");
      assert.isTrue(formatted.includes(value));
    }
  });

  should("CSS 展开和逐行缩进都保留名称中的非 ASCII 空格", () => {
    for (const space of ["\u00a0", "\u2003"]) {
      const compact = ".price" + space + "tag{color:red;}";
      assert.isTrue(api().formatCodeDocument(compact, "css").formatted.startsWith(".price" + space + "tag {"));
      const lines = [".price" + space, "{", "--key: red;", "}", space + "tag", "{", "color: blue;", "}"];
      const { formatted } = api().formatCodeDocument(lines.join("\n"), "css");
      assert.equal([lines[0], lines[4]], [formatted.split("\n")[0], formatted.split("\n")[4]]);
    }
  });

  should("JS 默认导出识别正则和对象后的除法，语句块后仍可写正则", async () => {
    for (const [source, expected] of [
      ["export default /[(]/;", true],
      ["export default { valueOf() { return 10; } } / 2;", 5],
      ["export default (null ?? false) ? 1 : {valueOf(){return 10;}} / 2;", 5],
      ["let n=0; switch(1){case 1:{} /[)]/.test(')') && n++;}export default n;", 1],
      ["const n={valueOf(){return 8;}}/2/2; export default n;", 2],
      ["const o={default:8}; export default o.default / 2;", 4],
      ["let n=false; if (true) {} /[)]/.test(')') && (n=true); export default n;", true],
    ]) {
      const { formatted } = api().formatCodeDocument(source, "javascript");
      const module = await import("data:text/javascript," + encodeURIComponent(formatted));
      assert.equal(expected, module.default instanceof RegExp ? module.default.test("(") : module.default);
    }
  });

  should("JS 展开保留自动分号插入、后缀运算及四种行结束符的含义", async () => {
    for (const newline of ["\n", "\r", "\u2028", "\u2029"]) {
      for (const [body, expected] of [
        ["return" + newline + "42;", undefined],
        ["const v=41" + newline + "return v+1;", 42],
        ["let a=2,b=1;a" + newline + "++b;return a+b;", 4],
        ["let v=1;// 保留注释边界" + newline + "return v;", 1],
      ]) {
        const source = `export function read(){${body}}`;
        const { formatted } = api().formatCodeDocument(source, "javascript");
        const module = await import("data:text/javascript," + encodeURIComponent(formatted));
        assert.equal(expected, module.read());
      }
    }
  });

  should("自动解压压缩后的 CSS、JavaScript 与 Java，同时保护字面量、正则、模板与控制流语义", () => {
    // 1. 压缩 CSS（含版权注释、后代选择器、data URI 分号与大括号、@media 嵌套、空规则）
    const minifiedCss =
      '/*! MIT */\nbody .card{margin:0;padding:4px 8px;background:url(data:image/svg+xml;base64,PHN2Zz57fTwvc3ZnPg==)}.empty{}@media(max-width:600px){.a .b{display:flex;gap:8px}}';
    const cssResult = api().formatCodeDocument(minifiedCss, "css", { indentSize: 2 });
    assert.isTrue(cssResult.metadata.unminified);
    assert.equal(
      [
        "/*! MIT */",
        "body .card {",
        "  margin:0;",
        "  padding:4px 8px;",
        "  background:url(data:image/svg+xml;base64,PHN2Zz57fTwvc3ZnPg==)",
        "}",
        ".empty {}",
        "@media(max-width:600px) {",
        "  .a .b {",
        "    display:flex;",
        "    gap:8px",
        "  }",
        "}",
      ].join("\n"),
      cssResult.formatted,
    );

    // 2. 压缩 JS（含正则、if 后正则、除法、模板嵌套对象、for 头部分号、Terser 逗号语句、else/catch 与 IIFE）
    const minifiedJs =
      '!function(e){"use strict";if(e)/[{}();]/g.test(e);var n=e/2+ +e;for(let i=0;i<3;i++){const s=`v:${{k:"}"}}`;e.push(s)}try{a=1,b=2}catch(err){console.error(err)}finally{done()}}([]);';
    const jsResult = api().formatCodeDocument(minifiedJs, "javascript", { indentSize: 2 });
    assert.isTrue(jsResult.metadata.unminified);
    assert.isTrue(jsResult.formatted.includes("if(e)/[{}();]/g.test(e);"));
    assert.isTrue(jsResult.formatted.includes("var n=e/2+ +e;"));
    assert.isTrue(jsResult.formatted.includes("for(let i=0; i<3; i++) {"));
    assert.isTrue(jsResult.formatted.includes('const s=`v:${{k:"}"}}`;'));
    assert.isTrue(jsResult.formatted.includes("    a=1,\n    b=2"));
    assert.isTrue(jsResult.formatted.includes("} catch(err) {"));
    assert.isTrue(jsResult.formatted.includes("} finally {"));
    assert.isTrue(jsResult.formatted.endsWith("}([]);"));
    // 确认解压后可再次通过词法与括号结构校验。
    assert.isTrue(api().validateCodeSource(jsResult.formatted, "javascript"));

    // 3. 含多行版权头 + 单行超长压缩体的真实 bundle 结构也能识别并自动解压。
    const bundleJs = [
      "/*",
      " * License line 1",
      " * License line 2",
      " * License line 3",
      " */",
      `function init(){${"a();".repeat(60)}return 1}`,
    ].join("\n");
    const bundleResult = api().formatCodeDocument(bundleJs, "javascript");
    assert.isTrue(bundleResult.metadata.unminified);
    assert.isTrue(bundleResult.metadata.lines > 60);

    // 4. 压缩 Java（含 for 循环、嵌套类与字符串）支持按指定缩进（含 Tab）自动解压。
    const minifiedJava =
      'public class Demo{public static void main(String[] args){for(int i=0;i<3;i++){System.out.println("{;}");}if(true){run();}else{stop();}}}';
    const javaResult = api().formatCodeDocument(minifiedJava, "java", { indent: "\t" });
    assert.isTrue(javaResult.metadata.unminified);
    assert.equal(
      [
        "public class Demo {",
        "\tpublic static void main(String[] args) {",
        "\t\tfor(int i=0; i<3; i++) {",
        '\t\t\tSystem.out.println("{;}");',
        "\t\t}",
        "\t\tif(true) {",
        "\t\t\trun();",
        "\t\t} else {",
        "\t\t\tstop();",
        "\t\t}",
        "\t}",
        "}",
      ].join("\n"),
      javaResult.formatted,
    );

    // 5. 未压缩的常规多行源码不触发解压，只按缩进整理并保留正则与跨行模板字面量。
    const regularJs = [
      "function demo() {",
      "const re = /{/g;",
      "const tpl = `line1",
      "    keep-indent`;",
      "return [re, tpl];",
      "}",
    ].join("\n");
    const regularResult = api().formatCodeDocument(regularJs, "javascript", { indentSize: 2 });
    assert.isFalse(regularResult.metadata.unminified);
    assert.equal(
      [
        "function demo() {",
        "  const re = /{/g;",
        "  const tpl = `line1",
        "    keep-indent`;",
        "  return [re, tpl];",
        "}",
      ].join("\n"),
      regularResult.formatted,
    );

    // 6. 为格式化后的 CSS、JavaScript、Java 与 XML 生成嵌套折叠树，忽略单行空块与字面量内大括号。
    assert.equal(2, cssResult.foldNodes.length);
    assert.equal("code.0", cssResult.foldNodes[0].id);
    assert.equal("{", cssResult.formatted.slice(cssResult.foldNodes[0].openStart, cssResult.foldNodes[0].openEnd));
    assert.equal("}", cssResult.formatted.slice(cssResult.foldNodes[0].closeStart, cssResult.foldNodes[0].closeEnd));
    assert.equal(1, cssResult.foldNodes[1].children.length);
    assert.equal("code.1.0", cssResult.foldNodes[1].children[0].id);

    assert.equal(1, jsResult.foldNodes.length);
    assert.isTrue(jsResult.foldNodes[0].children.length >= 4);
    assert.equal(1, javaResult.foldNodes.length);
    assert.equal(1, javaResult.foldNodes[0].children.length);
    assert.equal(3, javaResult.foldNodes[0].children[0].children.length);

    const xmlFold = api().formatXmlDocument(
      '<?xml version="1.0"?><root><item id="1"><title>Hi</title><empty/></item></root>',
    );
    assert.equal(1, xmlFold.foldNodes.length);
    assert.equal("<root>", xmlFold.foldNodes[0].openText);
    assert.equal("</root>", xmlFold.foldNodes[0].closeText);
    assert.equal(1, xmlFold.foldNodes[0].children.length);
    assert.equal('<item id="1">', xmlFold.foldNodes[0].children[0].openText);
    assert.equal(0, xmlFold.foldNodes[0].children[0].children.length);
  });

  should("保留 JavaScript 和 CSS 跨行字符串内的空格与原始行尾", () => {
    const cases = [
      ["javascript", ['const label = "left\\', '    right";']],
      ["css", [".label::before {", '  content: "left\\', '    right";', "}"]],
      ["css", [".label::before {", '  content: "\\41', '    B";', "}"]],
    ];
    for (const [kind, lines] of cases) {
      for (const lineEnding of ["\n", "\r\n"]) {
        const source = lines.join(lineEnding);
        const result = api().formatCodeDocument(source, kind);
        assert.equal(source, result.formatted);
        assert.isTrue(result.metadata.conservative);
      }
    }
  });

  should("重新缩进代码时保留跨行模板首行和续行的空白", async () => {
    for (const newline of ["\n", "\r\n"]) {
      const literal = ["`A  \t", "  ", " B`"].join(newline);
      const source = ["export function label() {", "const text = " + literal + ";", "return text;", "}"].join(newline);
      const { formatted } = api().formatCodeDocument(source, "javascript");
      assert.isTrue(formatted.includes("  const text = " + literal + ";"));
      const module = await import("data:text/javascript," + encodeURIComponent(formatted));
      assert.equal("A  \t\n  \n B", module.label());
    }
  });

  should("keep oversized documents unchanged and expose byte budgets", () => {
    const source = "x".repeat(api().CONFIRM_MAX_BYTES + 1);
    const result = api().formatDocument(source, "css");
    assert.isTrue(result.skipped);
    assert.equal(source, result.formatted);
    assert.equal(api().CONFIRM_MAX_BYTES + 1, result.metadata.bytes);
  });

  should("根据格式和用户设置计算自动阈值和硬上限", () => {
    const mib = 1024 * 1024;
    const limits = api().documentSizeLimits;
    assert.equal({ autoBytes: 2 * mib, maxBytes: 2 * mib }, limits("json"));
    assert.equal({ autoBytes: mib, maxBytes: 2 * mib }, limits("json", mib));
    assert.equal({ autoBytes: 0, maxBytes: 2 * mib }, limits("json", 0));
    for (const kind of ["xml", "css", "javascript", "java"]) {
      assert.equal({ autoBytes: 5 * mib, maxBytes: 10 * mib }, limits(kind, 10 * mib));
      assert.equal({ autoBytes: mib, maxBytes: 10 * mib }, limits(kind, mib));
    }
  });

  should("五种文档格式均按指定的制表符缩进", () => {
    for (const [kind, source, expected] of [
      ["json", '{"key":1}', '{\n\t"key": 1\n}'],
      ["xml", "<root><item/></root>", "<root>\n\t<item/>\n</root>"],
      ["css", ".item {\ncolor: red;\n}", ".item {\n\tcolor: red;\n}"],
      ["javascript", "function item() {\nreturn 1;\n}", "function item() {\n\treturn 1;\n}"],
      ["java", "class Item {\nint value;\n}", "class Item {\n\tint value;\n}"],
    ]) {
      assert.equal(expected, api().formatDocument(source, kind, { indent: "\t" }).formatted);
    }
  });
});
