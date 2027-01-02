// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM, ResourceLoader } from "jsdom";
import { renderEditedMarkdown } from "../../../pages/tools/markdown/editor_preview.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";

const quote = globalThis.BrowserToolboxSelectionQuote;

Deno.test("后台先清理再由浮窗生成，网址只做一次 Markdown 转义", () => {
  const safe = quote.cleanSource("正常标题", "https://example.test/a?first=1&second=2");
  assert.equal(safe.url, "https://example.test/a?first=1&second=2");
  const fromBackground = quote.create("正文", safe);
  const direct = quote.create("正文", {
    title: "正常标题",
    url: "https://example.test/a?first=1&second=2",
  });
  assert.deepEqual(fromBackground, direct);
  assert.match(fromBackground.text, /first=1&amp;second=2/);
  assert(!fromBackground.text.includes("&amp;amp;"));

  const hidden = quote.cleanSource("私人标题", "https://example.test/token/private-value");
  assert.equal(hidden.url, "");
  assert.equal(hidden.host, "example.test");
  assert.equal(hidden.omitted, "unsafePath");
  assert.deepEqual(quote.create("正文", hidden), {
    text: "> 正文\n>\n> — example\\.test",
    omitted: "unsafePath",
  });
  const spoofedTitle = quote.create("正文", {
    url: "",
    title: "![forged](https://evil.test/p.png)",
    host: "example.test",
    omitted: "unsafePath",
  });
  assert.equal(spoofedTitle.text, "> 正文\n>\n> — example\\.test");
  for (
    const host of [
      "example.test/path",
      "example.test\nimage",
      "user@example.test",
      "example.test?x=1",
    ]
  ) {
    const forged = quote.create("正文", {
      url: "",
      title: "恶意标题",
      host,
      omitted: "unsafePath",
    });
    assert.equal(forged.omitted, "invalidUrl");
    assert.equal(forged.text, "> 正文");
  }
});

Deno.test("逐行引用保留行及缩进，正文与标题的 Markdown 和 HTML 均作文本", () => {
  const result = quote.create(
    "  第一行\r\n\r\n![图](https://evil.test/a.png) <script>x</script> `代码`",
    {
      title: "账单 [标题](javascript:alert(1))\n续行",
      url: "https://help.example/billing",
    },
  );
  assert.equal(result.omitted, null);
  assert.equal(
    result.text,
    [
      ">   第一行",
      ">",
      "> \\!\\[图\\]\\(https://evil\\.test/a\\.png\\) &lt;script&gt;x&lt;/script&gt; \\`代码\\`",
      ">",
      "> — [账单 \\[标题\\]\\(javascript:alert\\(1\\)\\) 续行](https://help.example/billing)",
    ].join("\n"),
  );
});

Deno.test("渲染引文不能创建图片、脚本或页面请求", () => {
  const attempts = [];
  class Loader extends ResourceLoader {
    fetch(url) {
      attempts.push(url);
      return null;
    }
  }
  const dom = new JSDOM("<div id='preview'></div>", {
    url: "https://extension.example/",
    resources: new Loader(),
    runScripts: "dangerously",
  });
  try {
    const input = [
      "![x](https://evil.test/a.png)",
      "<script>globalThis.bad = true</script>",
      "[x](javascript:alert(1))",
    ].join("\n");
    const result = quote.create(input, {
      title: "](![x](https://evil.test/b.png))",
      url: "https://example.test/a)b",
    });
    const root = dom.window.document.getElementById("preview");
    assert.equal(renderEditedMarkdown(root, result.text).ok, true);
    assert.equal(root.querySelectorAll("img,script,iframe,object,embed").length, 0);
    assert.equal(dom.window.bad, undefined);
    assert.deepEqual(attempts, []);
  } finally {
    dom.window.close();
  }
});

Deno.test("用户信息、重复敏感参数、敏感片段及标题中的凭据不会带出", () => {
  const secret = "synthetic-private-value";
  const url =
    `https://user:${secret}@example.test/a?token=${secret}&ok=1&token=other-value#view?token=${secret}&token=again`;
  const result = quote.create("正文", { title: `示例 ${secret} ${url}`, url });
  assert.equal(result.omitted, null);
  assert.equal(result.text, "> 正文\n>\n> — [example\\.test](https://example.test/a?ok=1)");
  assert(!result.text.includes(secret));
  assert(!result.text.includes("other-value"));
  assert(!result.text.includes("again"));
  assert(!result.text.includes("user"));
});

Deno.test("目标中的括号、伪造图片、反斜杠和实体不能逃出链接", () => {
  const raw = "https://example.test/a)b]![x](https://evil.test/p.png?x=&NewLine;";
  const result = quote.create("内容", { title: "来源", url: raw });
  assert.equal(result.omitted, null);
  assert.match(result.text, /a%29b/);
  assert.match(result.text, /%28https:\/\/evil\.test\/p\.png/);
  assert.match(result.text, /&amp;NewLine;/);
  const destination = result.text.match(/\]\(([^\n]+)\)$/)?.[1];
  assert(destination);
  assert(!destination.includes("("));
  assert(!destination.includes(")"));
  const slash = quote.create("内容", { title: "x\\]![y](z)", url: "https://example.test/a%5Cb" });
  assert.match(slash.text, /a%5Cb/);
  assert.match(slash.text, /x\\\\\\\]\\!\\\[y\\\]/);
});

Deno.test("嵌套敏感参数、编码键和被删除值对应的标题均回退", () => {
  const cases = [
    {
      url:
        "https://example.test/a?redirect=https%3A%2F%2Fremote.test%2F%3Ftoken%3Dprivate123&safe=1",
      title: "private123",
    },
    { url: "https://example.test/a?%2574oken=private123&safe=1", title: "private123" },
    { url: "https://example.test/a#view?sig=private123&sig=private456", title: "private456" },
    {
      url: "https://example.test/a?api_key=private123",
      title: "https://example.test/a?api_key=private123",
    },
    { url: "https://example.test/a?accessToken=private123&safe=1", title: "private123" },
    {
      url:
        "https://example.test/a#route?next=https%3A%2F%2Fremote.test%2F%3FclientSecret%3Dprivate123",
      title: "private123",
    },
  ];
  for (const entry of cases) {
    const result = quote.create("正文", entry);
    assert.equal(result.omitted, null);
    assert(!/private123|private456|redirect|sig=|api_key/i.test(result.text));
    assert.match(result.text, /\[example\\\.test\]/);
  }
  const providerTitle = quote.create("正文", {
    title: `页面 sk-proj-${"A".repeat(32)}`,
    url: "https://example.test/a",
  });
  assert.match(providerTitle.text, /\[example\\\.test\]/);
  assert(!providerTitle.text.includes("sk-proj"));
});

Deno.test("敏感或无法检查的路径不猜地址，只显示安全主机名及省略原因", () => {
  for (
    const url of [
      "https://example.test/token/synthetic-value",
      "https://example.test/user/person%40example.test",
      `https://example.test/${"a".repeat(48)}`,
      "https://example.test/%2574oken/synthetic-value",
      "https://example.test/next%3Furl%3Dhttps%3A%2F%2Fx.test%2F%3Fsig%3Dprivate123",
      "https://example.test/a%ZZ",
    ]
  ) {
    const result = quote.create("正文", { title: "不应带出", url });
    assert.equal(result.omitted, "unsafePath");
    assert.equal(result.text, "> 正文\n>\n> — example\\.test");
  }
  for (
    const url of [
      "javascript:alert(1)",
      "https://example.test/a\nhttps://other.test/",
      "not a URL",
      "",
    ]
  ) {
    const result = quote.create("正文", { title: "标题", url });
    assert.equal(result.omitted, "invalidUrl");
    assert.equal(result.text, "> 正文");
  }
});

Deno.test("UTF-8 预算接受完整边界，超限返回空结果而不裁剪", () => {
  const complete = "汉".repeat(21845) + "a";
  assert.equal(new TextEncoder().encode(complete).length, 65536);
  const result = quote.create(complete, { title: "来源", url: "https://example.test/" });
  assert.equal(result.omitted, null);
  assert(result.text.includes(complete));
  const tooLong = quote.create(`${complete}a`, { title: "来源", url: "https://example.test/" });
  assert.deepEqual(tooLong, { text: "", omitted: "inputLimit" });
});
