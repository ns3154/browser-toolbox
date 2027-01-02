// SPDX-License-Identifier: GPL-3.0-or-later
// 使用合成文档验证按需扫描、隐私边界、取消和来源复核。
import { JSDOM } from "jsdom";
import "../../../content_scripts/browser_toolbox/tabs/tab_full_text_scanner.js";

const { createSession } = globalThis.BrowserToolboxTabFullTextScanner;
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const equal = (actual, expected, message) => {
  if (actual !== expected) {
    throw new Error(`${message}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  }
};
const sleep = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(body) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    url: "https://synthetic.test/",
    pretendToBeVisual: true,
  });
  const rect = { left: 20, right: 80, top: 20, bottom: 40, width: 60, height: 20 };
  dom.window.Range.prototype.getClientRects = () => [rect];
  return dom;
}

function harness(dom, options = {}) {
  const tuple = { sessionId: "synthetic-session", generation: 1, pageId: "page", attemptId: 1 };
  const messages = [];
  let session;
  session = createSession(dom.window.document, (message) => {
    messages.push(message);
    if (message.action === "pageChunk" && options.ack?.(message, session, tuple) !== false) {
      session.handle({ ...tuple, action: "chunkAck", chunkId: message.chunkId, accepted: true });
    }
  });
  let nextId = 0;
  const send = (action, data = {}) => {
    const id = ++nextId;
    session.handle({ ...tuple, ...data, action, id });
    return id;
  };
  const wait = async (predicate, timeout = 4000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const found = messages.find(predicate);
      if (found) return found;
      await sleep();
    }
    throw new Error("等待扫描器消息超时");
  };
  const request = async (action, data = {}) => {
    const id = send(action, data);
    return await wait((message) => message.id === id);
  };
  const start = async (query, data = {}) => {
    const response = await request("start", {
      query,
      matchCase: false,
      labels: {
        previous: "上一处",
        next: "下一处",
        return: "返回",
        close: "关闭",
        navigationFailed: "无法定位，请返回结果页重新搜索。",
      },
      ...data,
    });
    assert(response.ok, "开始请求未接受");
    return await wait((message) => message.action === "pageResult");
  };
  const chunks = () =>
    messages.filter((message) => message.action === "pageChunk").flatMap((m) => m.blocks);
  const close = () => {
    session.dispose();
    dom.window.close();
  };
  return { tuple, messages, send, wait, request, start, chunks, close, session };
}

Deno.test("仅提交后读取，跨行内节点匹配且保护区与段落断开", async () => {
  const dom = fixture(
    `<p>免费<strong>额度</strong> 和免费<span aria-hidden="true">隔离</span>额度</p>
    <p hidden>免费额度</p><p aria-hidden="TRUE">免费额度</p><p style="display:none">免费额度</p><p contenteditable>免费额度</p>
    <p role="textbox">免费额度</p><input value="免费额度"><iframe srcdoc="免费额度"></iframe>
    <p>免费</p><p>额度</p><table><tr><td>免费</td><td>额度</td></tr></table>
    <svg><text>免费额度</text></svg>`,
  );
  let reads = 0;
  const original = dom.window.Text.prototype.substringData;
  dom.window.Text.prototype.substringData = function (...args) {
    reads++;
    return original.apply(this, args);
  };
  const run = harness(dom);
  try {
    await sleep();
    equal(reads, 0, "输入前不应读取正文");
    const result = await run.start("免费额度");
    equal(result.status, "complete", "页面应完整扫描");
    equal(result.matchCount, 1, "受保护或跨块文字不能匹配");
    equal(run.chunks().length, 1, "应只有一段");
    const block = run.chunks()[0];
    const hit = block.snippets[0].spans[0];
    equal(block.snippets[0].text.slice(hit.start, hit.end), "免费额度", "跨节点偏移不正确");
    const extraction = await run.request("extract", { blockIds: [block.blockId], maxBytes: 1024 });
    assert(extraction.ok && extraction.value.blocks[0].text.includes("免费额度"), "原段摘录失败");
  } finally {
    run.close();
  }
});

Deno.test("CSS 分块阻断跨块命中和摘录，普通行内文字仍可连续搜索", async () => {
  const dom = fixture(
    '<p>前文<span style="display:block">免费</span><span style="display:grid">额度</span>后文</p>' +
      '<p><span style="display:contents">免费</span><strong>额度</strong></p>',
  );
  const run = harness(dom);
  try {
    equal((await run.start("免费额度")).matchCount, 1, "不得把不同 CSS 块拼成短语");
    const block = run.chunks()[0];
    const extracted = await run.request("extract", { blockIds: [block.blockId] });
    equal(extracted.value.blocks[0].text, "免费额度", "行内文字应保留");
  } finally {
    run.close();
  }
});

Deno.test("块级样式的 BR 仍是段内换行，不能中断后续段落扫描", async () => {
  const run = harness(fixture(
    '<p>甲<br style="display:block">乙</p><p>甲<br style="display:flex">乙</p>' +
      '<p>甲<br style="display:grid">乙</p><p>后续甲 乙</p>',
  ));
  try {
    const result = await run.start("甲 乙");
    equal(result.status, "complete", "BR 不得造成来源变更");
    equal(result.matchCount, 4, "换行前后和后续段落均可搜索");
    const first = run.chunks()[0];
    assert((await run.request("locate", { hitId: first.hitIds[0] })).ok, "跨 BR 应能定位");
    const extracted = await run.request("extract", { blockIds: [first.blockId] });
    equal(extracted.value.blocks[0].text, "甲\n乙", "摘录保留原换行");
  } finally {
    run.close();
  }
});

Deno.test("插槽中注释不隔断相邻文字，未分配的元素仍产生保护边界", async () => {
  const dom = fixture(
    '<p><x-card>免费<!-- -->额度</x-card></p><p><x-card>免费<span slot="private">隐文</span>额度</x-card></p>',
  );
  for (const host of dom.window.document.querySelectorAll("x-card")) {
    host.attachShadow({ mode: "open" }).innerHTML = "<slot></slot>";
  }
  const run = harness(dom);
  try {
    equal((await run.start("免费额度")).matchCount, 1, "仅注释两侧的文字可连续匹配");
    const extracted = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(extracted.value.blocks[0].text, "免费额度", "注释不应产生换行");
  } finally {
    run.close();
  }
});

Deno.test("折叠详情中的插槽只允许首个摘要内的可见文字", async () => {
  const dom = fixture(
    '<p><test-card>可见目标<span slot="second">第二目标</span><span slot="body">正文目标</span></test-card></p>',
  );
  const root = dom.window.document.querySelector("test-card").attachShadow({ mode: "open" });
  root.innerHTML = "<details><summary><slot></slot></summary>" +
    '<summary><slot name="second"></slot></summary><slot name="body"></slot></details>';
  const run = harness(dom);
  try {
    const result = await run.start("目标");
    equal(result.status, "complete", "折叠详情应完整扫描");
    equal(result.matchCount, 1, "仅首个摘要中的插槽可见");
    const first = run.chunks()[0];
    assert((await run.request("locate", { hitId: first.hitIds[0] })).ok, "可见摘要应能定位");
    const extracted = await run.request("extract", { blockIds: [first.blockId] });
    equal(extracted.value.blocks[0].text, "可见目标", "不能夹带其他摘要和折叠正文");
    root.querySelector("summary").before(dom.window.document.createElement("summary"));
    const changed = await run.request("extract", { blockIds: [first.blockId] });
    equal(changed.value.failures[0]?.reason, "SOURCE_CHANGED", "原摘要被折叠后不可再摘录");
  } finally {
    run.close();
  }
});

Deno.test("未投影和隐藏插槽中的原文均不得读取、命中或夹带到相邻摘录", async () => {
  const dom = fixture(
    "<p>前文<test-card>隐文一<b>隐文二</b></test-card>后文" +
      '<test-card><span slot="hidden">隐文三</span><b slot="folded">隐文五</b><span slot="public">公开</span></test-card>' +
      "<test-card>隐文四</test-card></p>",
  );
  const [plain, mixed, closed] = dom.window.document.querySelectorAll("test-card");
  plain.attachShadow({ mode: "open" }).innerHTML = "<b>组件正文</b>";
  mixed.attachShadow({ mode: "open" }).innerHTML =
    '<div hidden><slot name="hidden"></slot></div><details><slot name="folded"></slot></details><slot name="public"></slot>';
  const closedRoot = closed.attachShadow({ mode: "closed" });
  const previous = globalThis.chrome;
  globalThis.chrome = {
    dom: { openOrClosedShadowRoot: (el) => el === closed ? closedRoot : null },
  };
  const original = dom.window.Text.prototype.substringData;
  const reads = [];
  dom.window.Text.prototype.substringData = function (...args) {
    const value = original.apply(this, args);
    reads.push(value);
    return value;
  };
  const run = harness(dom);
  try {
    equal((await run.start("前文")).matchCount, 1, "公开文字可检索");
    const block = run.chunks()[0];
    const extracted = await run.request("extract", { blockIds: [block.blockId] });
    equal(extracted.value.blocks[0].text, "前文\n后文\n公开", "摘录应只含可见文字");
    assert(!reads.join("").includes("隐文"), "跳过受保护的文本节点");
    assert(!JSON.stringify(run.messages).includes("隐文"), "摘要和摘录不夹带隐文");
  } finally {
    globalThis.chrome = previous;
    run.close();
  }
});

Deno.test("查找后移除插槽或外部样式改为分块，定位和摘录均要重新验证", async () => {
  for (const changeSlot of [true, false]) {
    const dom = fixture(
      "<style>.split span { display:block }</style><p>免费<test-card><span>额度</span></test-card></p>",
    );
    const doc = dom.window.document;
    const root = doc.querySelector("test-card").attachShadow({ mode: "open" });
    root.innerHTML = "<slot></slot>";
    const run = harness(dom);
    try {
      equal((await run.start("免费额度")).matchCount, 1, "显示中的默认插槽应可匹配");
      const block = run.chunks()[0];
      if (changeSlot) root.querySelector("slot").remove();
      else doc.body.classList.add("split");
      const locate = await run.request("locate", { hitId: block.hitIds[0] });
      equal(locate.code, "SOURCE_CHANGED", "不能定位过期命中");
      const extracted = await run.request("extract", { blockIds: [block.blockId] });
      equal(extracted.value.failures[0]?.reason, "SOURCE_CHANGED", "不能导出过期段落");
    } finally {
      run.close();
    }
  }
});

Deno.test("大小写展开、符号、空白和代理对保留原文偏移", async () => {
  const dom = fixture(`<p>😀 İ<strong>X</strong>  a.b<br>末尾&nbsp; 文本</p>`);
  const run = harness(dom);
  try {
    const result = await run.start("i\u0307x");
    equal(result.matchCount, 1, "大小写展开应匹配");
    const { text, spans } = run.chunks()[0].snippets[0];
    equal(text.slice(spans[0].start, spans[0].end), "İX", "展开后未映射回原字符");
    assert(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(text), "片段拆开代理对");
    const extraction = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(extraction.value.blocks[0].text, "😀 İX  a.b\n末尾\u00a0 文本", "摘录未保留原始空白");
  } finally {
    run.close();
  }
  const dom2 = fixture("<p>a.b aXb A.B</p>");
  const run2 = harness(dom2);
  try {
    equal((await run2.start("a.b")).matchCount, 2, "符号必须字面匹配");
  } finally {
    run2.close();
  }
});

Deno.test("隐藏 html/body 和闭合详情、代码编辑器、SVG 均不可读取", async () => {
  for (const target of ["html", "body"]) {
    const dom = fixture("<p>仅合成样例</p>");
    dom.window.document.querySelector(target).setAttribute("aria-hidden", "true");
    const run = harness(dom);
    try {
      const result = await run.start("合成");
      equal(result.status, "skipped", "隐藏根必须跳过");
      equal(result.matchCount, 0, "隐藏根不得有结果");
    } finally {
      run.close();
    }
  }
  const dom = fixture(`<details><summary>可见样例</summary><p>私有样例</p></details>
    <div class="monaco-editor">私有样例</div><svg><text>私有样例</text></svg>`);
  const run = harness(dom);
  try {
    equal((await run.start("私有样例")).matchCount, 0, "闭合或受保护内容不可搜索");
  } finally {
    run.close();
  }
});

Deno.test("字节和节点限制内的残缺段明确禁止摘录", async () => {
  for (
    const config of [
      { body: "<p>abc其余内容</p>", limits: { bytes: 6 } },
      { body: "<p>abc<span>其余内容</span></p>", limits: { nodes: 4 } },
    ]
  ) {
    const dom = fixture(config.body);
    const run = harness(dom);
    try {
      const result = await run.start("abc", { limits: config.limits });
      equal(result.status, "partial", "预算耗尽应标部分");
      equal(result.matchCount, 1, "限制内命中应保留");
      const extracted = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
      equal(extracted.value.blocks.length, 0, "残缺段不可当作完整摘录");
      equal(extracted.value.failures[0].reason, "LIMIT", "缺少超限原因");
    } finally {
      run.close();
    }
  }
});

Deno.test("同段命中合并摘要并保留所有命中编号，段摘要总长有界", async () => {
  const dom = fixture(`<p>额度重置后，额度重新计算</p><p>${"hit".repeat(100)}尾部</p>`);
  const run = harness(dom);
  try {
    equal((await run.start("额度")).matchCount, 2, "重复命中计数错误");
    const block = run.chunks()[0];
    equal(block.snippets.length, 1, "相邻窗口必须合并");
    equal(block.snippets[0].text, "额度重置后，额度重新计算", "同段重复显示");
    equal(block.snippets[0].spans.length, 2, "应保留两处可定位高亮");
  } finally {
    run.close();
  }
  const dom2 = fixture(`<p>${"hit".repeat(100)}尾部</p>`);
  const run2 = harness(dom2);
  try {
    const result = await run2.start("hit");
    equal(result.status, "partial", "达到命中上限应标部分");
    const block = run2.chunks()[0];
    equal(block.hitIds.length, 100, "所有命中都应有编号");
    assert(
      block.snippets.reduce((sum, snippet) => sum + [...snippet.text].length, 0) <= 240,
      "摘要超限",
    );
    assert(
      block.snippets.every(({ text, spans }) =>
        spans.every((span) => span.start >= 0 && span.end <= text.length && span.start < span.end)
      ),
      "片段偏移无效",
    );
  } finally {
    run2.close();
  }
});

Deno.test("取消只保留已确认分片，未确认分片不计数", async () => {
  const dom = fixture("<p>命中一</p><p>命中二</p>");
  let n = 0;
  const run = harness(dom, { ack: () => ++n === 1 });
  try {
    const startId = run.send("start", { query: "命中", labels: {} });
    assert((await run.wait((item) => item.id === startId)).ok, "开始请求失败");
    await run.wait((item) => item.action === "pageChunk" && n === 2);
    await run.request("cancel");
    const result = await run.wait((item) => item.action === "pageResult");
    equal(result.status, "cancelled", "应返回已取消");
    equal(result.matchCount, 1, "未确认分片不得计数");
    const [first, second] = run.chunks();
    const result1 = await run.request("extract", { blockIds: [first.blockId, second.blockId] });
    equal(result1.value.blocks.length, 1, "应保留已确认摘录");
    equal(result1.value.failures[0].reason, "NOT_FOUND", "未确认分片不得保留");
  } finally {
    run.close();
  }
});

Deno.test("定位后发生上下文之外改动仍不得返回旧摘录", async () => {
  const dom = fixture(`<p>${"前".repeat(60)}目标${"后".repeat(60)}</p>`);
  const run = harness(dom);
  try {
    await run.start("目标");
    const block = run.chunks()[0];
    dom.window.document.querySelector("p").firstChild.data = `${"前".repeat(60)}目标${
      "后".repeat(59)
    }变`;
    const located = await run.request("locate", { hitId: block.hitIds[0], navigation: {} });
    assert(located.ok, "上下文唯一时应可重新定位");
    const extraction = await run.request("extract", { blockIds: [block.blockId] });
    equal(extraction.value.blocks.length, 0, "不可返回旧段落");
    equal(extraction.value.failures[0].reason, "SOURCE_CHANGED", "来源变化应明确报出");
  } finally {
    run.close();
  }
});

Deno.test("重绘唯一可重定位，重复上下文和不可见矩形均拒绝", async () => {
  const dom = fixture("<main><p>前文目标后文</p></main>");
  const run = harness(dom);
  try {
    await run.start("目标");
    const hitId = run.chunks()[0].hitIds[0];
    dom.window.document.querySelector("main").innerHTML = "<p>前文目标后文</p>";
    assert((await run.request("locate", { hitId, navigation: {} })).ok, "唯一重绘应定位");
    dom.window.document.querySelector("main").innerHTML = "<p>前文目标后文</p><p>前文目标后文</p>";
    equal(
      (await run.request("locate", { hitId, navigation: {} })).code,
      "SOURCE_CHANGED",
      "歧义必须拒绝",
    );
  } finally {
    run.close();
  }
  const dom2 = fixture("<p>目标</p>");
  dom2.window.Range.prototype.getClientRects = () => [];
  const run2 = harness(dom2);
  try {
    await run2.start("目标");
    equal(
      (await run2.request("locate", { hitId: run2.chunks()[0].hitIds[0] })).code,
      "NOT_FOUND",
      "零矩形不可报成功",
    );
  } finally {
    run2.close();
  }
});

Deno.test("同页两个会话独立，清理一个不影响另一个", async () => {
  const dom = fixture("<p>目标</p>");
  const first = harness(dom), second = harness(dom);
  try {
    await Promise.all([first.start("目标"), second.start("目标")]);
    assert(
      (await first.request("locate", { hitId: first.chunks()[0].hitIds[0] })).ok,
      "首会话定位失败",
    );
    assert(
      (await second.request("locate", { hitId: second.chunks()[0].hitIds[0] })).ok,
      "次会话定位失败",
    );
    equal(
      dom.window.document.querySelectorAll('[data-browser-toolbox-ui="full-text-navigation"]')
        .length,
      2,
      "两个控件应独立存在",
    );
    await first.request("clear");
    equal(
      dom.window.document.querySelectorAll('[data-browser-toolbox-ui="full-text-navigation"]')
        .length,
      1,
      "清理不应影响另一会话",
    );
    const extracted = await second.request("extract", { blockIds: [second.chunks()[0].blockId] });
    equal(extracted.value.blocks[0].text, "目标", "另一会话锚点丢失");
  } finally {
    first.session.dispose();
    second.close();
  }
});

Deno.test("现代编辑器和零尺寸裁剪区不可读，普通代码及可滚动正文仍可见", async () => {
  const dom = fixture(`<div class="cm-editor"><div class="cm-content">私有样例</div></div>
    <div style="overflow:hidden;width:0;height:0">私有样例</div>
    <pre><code>普通代码</code></pre><div style="overflow:auto">普通代码</div>`);
  const run = harness(dom);
  try {
    equal((await run.start("私有样例")).matchCount, 0, "编辑器或裁剪区不可读取");
  } finally {
    run.close();
  }
  const dom2 = fixture("<pre><code>普通代码</code></pre><div style='overflow:auto'>普通代码</div>");
  const run2 = harness(dom2);
  try {
    equal((await run2.start("普通代码")).matchCount, 2, "普通代码或可滚动正文被误跳过");
  } finally {
    run2.close();
  }
});

Deno.test("超长单节点按预算小块读取，不截断为可导出段落", async () => {
  const dom = fixture(`<p>命中${"甲".repeat(100000)}</p>`);
  const original = dom.window.Text.prototype.substringData;
  const sizes = [];
  dom.window.Text.prototype.substringData = function (start, count) {
    sizes.push(count);
    return original.call(this, start, count);
  };
  const run = harness(dom);
  try {
    const result = await run.start("命中", { limits: { bytes: 20000 } });
    equal(result.status, "partial", "达到字节预算应标记部分");
    equal(result.reason, "LIMIT", "端口原因必须是后台统一枚举");
    assert(Math.max(...sizes) <= 8192, "超长节点读取块超过上限");
    assert(
      result.metrics.bytes <= 20000 && Number.isFinite(result.metrics.maxSliceMs),
      "缺少有界测量",
    );
    const extraction = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(extraction.value.failures[0].reason, "LIMIT", "超长段摘录必须失败");
  } finally {
    run.close();
  }
});

Deno.test("摘录零剩余额度不得回退为默认值，单段 16KiB 上限生效", async () => {
  const dom = fixture(`<p>目标</p><p>目标${"a".repeat(16384)}</p>`);
  const run = harness(dom);
  try {
    await run.start("目标");
    const [small, large] = run.chunks();
    const zero = await run.request("extract", { blockIds: [small.blockId], maxBytes: 0 });
    equal(zero.value.blocks.length, 0, "零余额不能返回原文");
    equal(zero.value.failures[0].reason, "LIMIT", "零余额必须明确提示");
    const over = await run.request("extract", { blockIds: [large.blockId], maxBytes: 512 * 1024 });
    equal(over.value.blocks.length, 0, "超出单段 16KiB 不可截断导出");
    equal(over.value.failures[0].reason, "LIMIT", "单段超限必须明确提示");
  } finally {
    run.close();
  }
});

Deno.test("非 HTML 文档和拆开的代理对查询在读取前拒绝", async () => {
  const dom = new JSDOM(
    "<html xmlns='http://www.w3.org/1999/xhtml'><body><p>目标</p></body></html>",
    {
      contentType: "application/xhtml+xml",
      url: "https://synthetic.test/",
    },
  );
  const run = harness(dom);
  try {
    const result = await run.start("目标");
    equal(result.status, "skipped", "非 HTML 文档应跳过");
    equal(result.reason, "UNSUPPORTED", "应标记不支持类型");
  } finally {
    run.close();
  }
  const dom2 = fixture("<p>😀</p>");
  const run2 = harness(dom2);
  try {
    const response = await run2.request("start", { query: "\ud83d", labels: {} });
    assert(!response.ok, "不能搜索拆开的代理对");
  } finally {
    run2.close();
  }
});

Deno.test("确认与停止同一轮发生时保留已确认锚点", async () => {
  const dom = fixture("<p>已确认目标</p><p>稍后目标</p>");
  const run = harness(dom, {
    ack: (message, session, tuple) => {
      session.handle({ ...tuple, action: "chunkAck", chunkId: message.chunkId, accepted: true });
      session.handle({ ...tuple, action: "cancel", id: "cancel-in-same-turn" });
      return false;
    },
  });
  try {
    const result = await run.start("目标");
    equal(result.status, "cancelled", "应返回已停止");
    equal(result.matchCount, 1, "确认后的首个分片不得丢失");
    const extracted = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(extracted.value.blocks.length, 1, "已确认锚点须可继续提取");
  } finally {
    run.close();
  }
});

Deno.test("命中后来源变为受保护或祖先裁剪时不可定位和摘录", async () => {
  for (
    const mutate of [
      (root) => root.setAttribute("contenteditable", "true"),
      (root) => root.setAttribute("aria-hidden", "true"),
      (root) => root.setAttribute("style", "overflow:hidden;width:0;height:0"),
    ]
  ) {
    const dom = fixture("<div id='region'><p>唯一目标</p></div>");
    const run = harness(dom);
    try {
      await run.start("目标");
      const block = run.chunks()[0];
      mutate(dom.window.document.querySelector("#region"));
      equal(
        (await run.request("locate", { hitId: block.hitIds[0] })).code,
        "SOURCE_CHANGED",
        "受保护来源不可定位",
      );
      const extracted = await run.request("extract", { blockIds: [block.blockId] });
      equal(extracted.value.failures[0].reason, "SOURCE_CHANGED", "受保护来源不可摘录");
    } finally {
      run.close();
    }
  }
});

Deno.test("稳定定位只核对一次原文，核对后失效的范围不触发滚动", async () => {
  const dom = fixture("<p>定位目标</p>");
  const run = harness(dom);
  try {
    await run.start("目标");
    const hitId = run.chunks()[0].hitIds[0];
    const range = dom.window.Range.prototype;
    const original = range.toString;
    let reads = 0;
    range.toString = function () {
      reads++;
      return original.call(this);
    };
    assert((await run.request("locate", { hitId })).ok, "稳定命中必须可以定位");
    equal(reads, 1, "不应为同一锚点重复核验原文");

    let measured = false;
    range.getClientRects = () => {
      measured = true;
      return [];
    };
    range.toString = function () {
      const text = original.call(this);
      // 模拟核验即将结束时网页改写段落，旧原文匹配也不能继续使用旧位置。
      dom.window.document.querySelector("p").textContent = "已变更";
      return text;
    };
    const stale = await run.request("locate", { hitId });
    assert(!stale.ok && stale.code === "SOURCE_CHANGED", "段落变化必须使定位失效");
    assert(!measured, "不得测量或滚动已失效的命中范围");
  } finally {
    run.close();
  }
});

Deno.test("定位复用本次祖先样式，滚动后重测矩形，下次定位重新识别裁剪", async () => {
  const dom = fixture('<div style="overflow-y: auto"><p>定位目标</p></div>');
  const { window } = dom;
  const panel = window.document.querySelector("div");
  const run = harness(dom);
  try {
    let top = 120;
    let scrolls = 0;
    panel.getBoundingClientRect = () => ({
      left: 0,
      right: 100,
      top: 0,
      bottom: 80,
      width: 100,
      height: 80,
    });
    panel.scrollBy = (delta) => {
      scrolls++;
      top -= delta.top;
    };
    window.Range.prototype.getClientRects = () => [
      { left: 20, right: 80, top, bottom: top + 10, width: 60, height: 10 },
    ];
    await run.start("目标");
    const hitId = run.chunks()[0].hitIds[0];
    const read = window.getComputedStyle.bind(window);
    let reads = 0;
    window.getComputedStyle = (element) => {
      if (element === panel) reads++;
      return read(element);
    };
    assert((await run.request("locate", { hitId })).ok, "滚动容器内的命中应该可达");
    equal(reads, 1, "这次定位和滚动只应取一次同一祖先的样式");
    equal(scrolls, 1, "没有按命中所在容器滚动");
    equal(top, 40, "滚动后命中没有进入容器可见区域");
    top = 120;
    panel.style.overflowY = "hidden";
    const clipped = await run.request("locate", { hitId });
    assert(!clipped.ok, "更换裁剪样式后不得沿用上次定位的滚动权限");
    equal(scrolls, 1, "不能继续滚动已禁止滚动的祖先");
  } finally {
    run.close();
  }
});

Deno.test("512 层合成嵌套仍在原节点与时间预算内扫描", async () => {
  const dom = fixture("<main id='root'></main>");
  let current = dom.window.document.querySelector("#root");
  for (let depth = 0; depth < 512; depth++) {
    const child = dom.window.document.createElement("span");
    current.append(child);
    current = child;
  }
  current.append(dom.window.document.createTextNode("深层目标"));
  const run = harness(dom);
  try {
    const result = await run.start("目标");
    equal(result.status, "complete", "深层嵌套不能静默略过");
    equal(result.matchCount, 1, "深层嵌套命中丢失");
    assert(result.metrics.nodes >= 514 && result.metrics.nodes < 50000, "节点计数错误");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const locateStarted = performance.now();
    try {
      const block = run.chunks()[0];
      assert((await run.request("locate", { hitId: block.hitIds[0] })).ok, "深层命中定位失败");
      const excerpt = await run.request("extract", { blockIds: [block.blockId] });
      equal(excerpt.value.blocks.length, 1, "深层段落摘录失败");
      assert(ticks > 1, "深层定位和摘录期间没有让出事件循环");
    } finally {
      clearInterval(timer);
    }
    console.log(
      JSON.stringify({
        depth: 512,
        elapsedMs: result.metrics.elapsedMs,
        maxSliceMs: result.metrics.maxSliceMs,
      }),
    );
    console.log(
      JSON.stringify({
        locateAndExtractMs: performance.now() - locateStarted,
        yieldedTicks: ticks,
      }),
    );
  } finally {
    run.close();
  }
});

Deno.test("定位与释放不改变原选区，页面宿主不含查询和摘要", async () => {
  const dom = fixture("<p id='original'>原有选择</p><p>合成命中词</p>");
  const selection = dom.window.getSelection();
  const original = dom.window.document.createRange();
  original.selectNodeContents(dom.window.document.querySelector("#original"));
  selection.addRange(original);
  const run = harness(dom);
  try {
    await run.start("命中词");
    assert((await run.request("locate", { hitId: run.chunks()[0].hitIds[0] })).ok, "定位失败");
    equal(selection.toString(), "原有选择", "定位改动了原选区");
    const host = dom.window.document.querySelector(
      '[data-browser-toolbox-ui="full-text-navigation"]',
    );
    assert(host && host.shadowRoot === null, "控件必须使用闭合 shadow");
    assert(
      !host.outerHTML.includes("命中词") && !host.outerHTML.includes("合成命中词"),
      "页面宿主泄漏查询或摘要",
    );
    await run.request("dispose");
    equal(selection.toString(), "原有选择", "清理改动了原选区");
    assert(
      !dom.window.document.querySelector('[data-browser-toolbox-ui="full-text-navigation"]'),
      "清理后仍有控件",
    );
  } finally {
    run.close();
  }
});

Deno.test("混合脚本、空白与代理对跨分块匹配仍映射原始字符", async () => {
  const prefix = "x".repeat(8190);
  const dom = fixture(`<p>${prefix}😀\n \tAa 中İΣ</p>`);
  const run = harness(dom);
  try {
    const result = await run.start("😀 aa");
    equal(result.matchCount, 1, "跨块混合空白应被归一化");
    const snippet = run.chunks()[0].snippets.find((part) => part.spans.length);
    const span = snippet.spans[0];
    equal(snippet.text.slice(span.start, span.end), "😀\n \tAa", "分块结果未映射回原始字符");
    const extract = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(extract.value.blocks[0].text, `${prefix}😀\n \tAa 中İΣ`, "分块摘录改变了原文");
  } finally {
    run.close();
  }
  const dom2 = fixture("<p>中İΣ文</p>");
  const run2 = harness(dom2);
  try {
    equal((await run2.start("i\u0307σ")).matchCount, 1, "长度扩展和希腊上下文应沿用逐码点语义");
    const { text, spans } = run2.chunks()[0].snippets[0];
    equal(text.slice(spans[0].start, spans[0].end), "İΣ", "大小写扩展的原始范围错误");
  } finally {
    run2.close();
  }
});

Deno.test("大小写展开跨越短段及长段偏移页时仍能定位和摘录", async () => {
  for (const [prefix, expanded] of [[63, 1], [8191, 32]]) {
    const text = `${"a".repeat(prefix)}${"İ".repeat(expanded)}`;
    const dom = fixture(`<p>${text}</p>`);
    const run = harness(dom);
    try {
      const query = `a${"i\u0307".repeat(expanded)}`;
      const result = await run.start(query);
      equal(result.status, "complete", "完整段落应扫描完成");
      equal(result.matchCount, 1, "大小写展开后的跨页匹配丢失");
      const block = run.chunks()[0], snippet = block.snippets.find((item) => item.spans.length);
      const span = snippet.spans[0];
      equal(
        snippet.text.slice(span.start, span.end),
        `a${"İ".repeat(expanded)}`,
        "跨页命中未映射回原文",
      );
      assert((await run.request("locate", { hitId: block.hitIds[0] })).ok, "跨页命中定位失败");
      const extracted = await run.request("extract", { blockIds: [block.blockId] });
      equal(extracted.value.blocks[0].text, text, "跨页摘录改变了原文");
    } finally {
      run.close();
    }
  }
});

Deno.test("前后导航失败只显示本地化固定提示并保留返回按钮", async () => {
  const dom = fixture("<p>合成目标</p>");
  let captured;
  const attach = dom.window.Element.prototype.attachShadow;
  dom.window.Element.prototype.attachShadow = function (options) {
    captured = attach.call(this, options);
    return captured;
  };
  const run = harness(dom);
  try {
    await run.start("目标");
    const hitId = run.chunks()[0].hitIds[0];
    assert((await run.request("locate", { hitId })).ok, "定位失败");
    const toolbar = captured.querySelector('[role="toolbar"]');
    assert(toolbar.style.colorScheme === "light dark", "浮条必须支持深浅两种配色");
    const status = captured.querySelector('[data-role="navigation-status"]');
    assert(
      status.hidden && status.getAttribute("aria-live") === "polite",
      "提示初始状态或读屏属性错误",
    );
    run.session.handle({ ...run.tuple, action: "controlError", code: "UNKNOWN", text: "伪造内容" });
    assert(status.hidden, "未知错误码不可显示");
    run.session.handle({
      ...run.tuple,
      action: "controlError",
      code: "SOURCE_CHANGED",
      text: "伪造内容",
    });
    equal(status.textContent, "无法定位，请返回结果页重新搜索。", "错误提示只能使用固定本地化文案");
    assert(
      !status.hidden && !captured.querySelector('[data-action="return"]').disabled,
      "错误后应保留返回按钮",
    );
    assert((await run.request("locate", { hitId })).ok, "重新定位失败");
    assert(
      captured.querySelector('[data-role="navigation-status"]').hidden,
      "成功定位后应清除旧提示",
    );
    dom.window.document.querySelector("p").textContent = "内容已经变化";
    equal((await run.request("locate", { hitId })).code, "SOURCE_CHANGED", "变化来源不可跳转");
    assert(
      dom.window.document.querySelector('[data-browser-toolbox-ui="full-text-navigation"]'),
      "失败前不能销毁原控件",
    );
    run.session.handle({ ...run.tuple, action: "controlError", code: "SOURCE_CHANGED" });
    assert(
      !captured.querySelector('[data-role="navigation-status"]').hidden &&
        !captured.querySelector('[data-action="return"]').disabled,
      "失败后提示和返回必须可用",
    );
  } finally {
    run.close();
  }
});

Deno.test("命中段变化后立即清除旧高亮并保留返回控件", async () => {
  const dom = fixture("<p>合成目标</p>");
  let captured;
  const attach = dom.window.Element.prototype.attachShadow;
  dom.window.Element.prototype.attachShadow = function (options) {
    captured = attach.call(this, options);
    return captured;
  };
  const run = harness(dom);
  try {
    await run.start("目标");
    assert((await run.request("locate", { hitId: run.chunks()[0].hitIds[0] })).ok, "定位失败");
    const overlay = captured.querySelector('[aria-hidden="true"]');
    assert(overlay.children.length > 0, "应先绘制高亮");
    dom.window.document.querySelector("p").firstChild.data = "内容变化";
    await sleep(1);
    equal(overlay.children.length, 0, "变化后不能保留旧高亮");
    assert(!captured.querySelector('[data-action="return"]').disabled, "应保留返回按钮");
  } finally {
    run.close();
  }
});

Deno.test("开始确认发送失败后立即释放且不读取正文", async () => {
  const dom = fixture("<p>合成正文</p>");
  let reads = 0;
  const original = dom.window.Text.prototype.substringData;
  dom.window.Text.prototype.substringData = function (...args) {
    reads++;
    return original.apply(this, args);
  };
  const session = createSession(dom.window.document, () => {
    throw new Error("断连");
  });
  try {
    session.handle({
      id: "r",
      action: "start",
      sessionId: "s",
      generation: 1,
      pageId: "p",
      attemptId: 1,
      query: "正文",
      labels: {},
    });
    await sleep();
    equal(reads, 0, "断连后不得继续读取");
  } finally {
    session.dispose();
    dom.window.close();
  }
});

Deno.test("等待后续段落复核时前段变化，不得回复过期原文", async () => {
  const dom = fixture(
    `<p id="first">目标甲</p><p id="second">目标乙</p><section>${
      "<span>x</span>".repeat(1500)
    }</section>`,
  );
  const run = harness(dom);
  try {
    await run.start("目标");
    const [first, second] = run.chunks();
    const target = dom.window.document.querySelector("#second");
    target.textContent = "目标乙";
    const secondText = target.firstChild;
    const originalRead = dom.window.Text.prototype.substringData;
    let scheduled = false;
    dom.window.Text.prototype.substringData = function (...args) {
      if (this === secondText && !scheduled) {
        scheduled = true;
        setTimeout(() => {
          dom.window.document.querySelector("#first").textContent = "已更改";
        }, 0);
      }
      return originalRead.apply(this, args);
    };
    const result = await run.request("extract", { blockIds: [first.blockId, second.blockId] });
    assert(result.ok, "摘录请求应有逐段结果");
    assert(scheduled, "未进入后续段落重定位过程");
    assert(
      !result.value.blocks.some((item) => item.blockId === first.blockId),
      "不得回复变化前原文",
    );
    assert(
      result.value.failures.some((item) =>
        item.blockId === first.blockId && item.reason === "SOURCE_CHANGED"
      ),
      "应标明前段变化",
    );
  } finally {
    run.close();
  }
});

Deno.test("同一段保护区两侧只生成一个块，安全文字以换行连接", async () => {
  const dom = fixture(
    '<p>命中甲<span hidden>不应读取</span>命中乙<input value="不应读取"><span contenteditable>不应读取</span>尾文</p>',
  );
  const locatedNodes = new Set();
  dom.window.Range.prototype.getClientRects = function () {
    locatedNodes.add(this.startContainer);
    return [{ left: 20, right: 80, top: 20, bottom: 40, width: 60, height: 20 }];
  };
  const run = harness(dom);
  try {
    equal((await run.start("命中")).matchCount, 2, "两侧命中均应保留");
    equal(run.chunks().length, 1, "同一段不应拆成多个勾选块");
    equal(run.chunks()[0].hitIds.length, 2, "应能逐处定位");
    const extracted = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(extracted.value.blocks[0].text, "命中甲\n命中乙\n尾文", "只拼接已核验可见文字");
    const paragraph = dom.window.document.querySelector("p");
    const first = paragraph.firstChild, second = paragraph.querySelector("span").nextSibling;
    for (const hitId of run.chunks()[0].hitIds) {
      assert((await run.request("locate", { hitId })).ok, "每一侧应可单独定位");
    }
    assert(locatedNodes.has(first) && locatedNodes.has(second), "两侧定位没有覆盖各自原始节点");
    paragraph.innerHTML =
      '命中甲<span hidden>不应读取</span>命中乙<input value="不应读取"><span contenteditable>不应读取</span>尾文';
    for (const hitId of run.chunks()[0].hitIds) {
      assert((await run.request("locate", { hitId })).ok, "安全片段重绘后应唯一重定位");
    }
    const redrawn = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(redrawn.value.blocks[0].text, "命中甲\n命中乙\n尾文", "重绘后摘录未保持安全分段");
  } finally {
    run.close();
  }
});

Deno.test("保护边界不允许跨越，合法重叠起点与普通 br 仍可命中", async () => {
  const dom = fixture("<p>a<span hidden>不可见</span>a a</p>");
  const run = harness(dom);
  try {
    const result = await run.start("a a");
    equal(result.matchCount, 1, "拒绝跨边界候选后仍须找到合法重叠起点");
    const { text, spans } = run.chunks()[0].snippets[0];
    equal(text.slice(spans[0].start, spans[0].end), "a a", "定位不能跨越保护区");
  } finally {
    run.close();
  }
  const dom2 = fixture("<p>前半<span hidden>隐私</span>后半</p>");
  const run2 = harness(dom2);
  try {
    equal((await run2.start("前半 后半")).matchCount, 0, "不可把合成换行当作可跨越空格");
  } finally {
    run2.close();
  }
  const dom3 = fixture("<p>前半<br>后半</p>");
  const run3 = harness(dom3);
  try {
    equal((await run3.start("前半 后半")).matchCount, 1, "普通 br 应仍可跨行匹配");
  } finally {
    run3.close();
  }
});

Deno.test("同段仅一侧命中仍可摘录全部安全部分，保护值不得进入消息", async () => {
  const dom = fixture(
    '<p>唯一命中<span aria-hidden="true">合成隐藏值</span>尾文<input value="合成表单值"><span contenteditable>合成编辑值</span>末尾</p>',
  );
  const run = harness(dom);
  try {
    equal((await run.start("唯一命中")).matchCount, 1, "单侧命中丢失");
    equal(run.chunks().length, 1, "同段只应有一个块");
    const extracted = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(extracted.value.blocks[0].text, "唯一命中\n尾文\n末尾", "安全分段摘录错误");
    const serialized = JSON.stringify(run.messages);
    for (const secret of ["合成隐藏值", "合成表单值", "合成编辑值"]) {
      assert(!serialized.includes(secret), "受保护内容进入了端口消息");
    }
    dom.window.document.querySelector("p").lastChild.data = "改动";
    const changed = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(changed.value.failures[0].reason, "SOURCE_CHANGED", "可见正文变化后不可返回旧摘录");
  } finally {
    run.close();
  }
});

Deno.test("body 直接文本隔保护节点保持独立块", async () => {
  const dom = fixture('命中<input value="合成表单值">命中');
  const run = harness(dom);
  try {
    equal((await run.start("命中")).matchCount, 2, "应保留两个命中");
    equal(run.chunks().length, 2, "body 松散文本不可因相同根而错误合并");
  } finally {
    run.close();
  }
});

Deno.test("保护边界后的字节截断仍不可作为完整段导出", async () => {
  const dom = fixture("<p>命中<span hidden>不可见</span>后面很长的正文</p>");
  const run = harness(dom);
  try {
    const result = await run.start("命中", { limits: { bytes: 10 } });
    equal(result.status, "partial", "应标记字节截断");
    equal(result.matchCount, 1, "限制内命中应保留");
    assert(result.metrics.bytes <= 10, "源文本字节超过预算");
    const excerpt = await run.request("extract", { blockIds: [run.chunks()[0].blockId] });
    equal(excerpt.value.blocks.length, 0, "残缺段不能导出");
    equal(excerpt.value.failures[0].reason, "LIMIT", "残缺原因应为超限");
    assert(!JSON.stringify(run.messages).includes("不可见"), "保护值不能进入结果");
  } finally {
    run.close();
  }
});
