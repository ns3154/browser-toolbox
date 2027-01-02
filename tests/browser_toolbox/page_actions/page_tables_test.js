// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../pages/tools/table_tool.js";
import "../../../content_scripts/browser_toolbox/page_actions/page_tables.js";

async function fixture(html, test) {
  const { window: win } = new JSDOM("<!doctype html><body>" + html, {
    url: "https://example.test/source",
    pretendToBeVisual: true,
  });
  const doc = win.document;
  const host = doc.createElement("div");
  host.style.setProperty("--bt-panel-width", "740px", "important");
  doc.documentElement.append(host);
  const shadow = host.attachShadow({ mode: "closed" });
  const root = doc.createElement("main");
  shadow.append(root);
  const abort = new win.AbortController();
  const message = (key, values = {}) => [key, ...Object.values(values)].join(" ");
  const ctx = { host, root, message, signal: abort.signal, close: () => abort.abort() };
  const get = (id) => root.querySelector("#bt-tables-" + id);
  const change = (id, value) => {
    const element = get(id);
    if (element.type === "checkbox") element.checked = value;
    else element.value = value;
    element.dispatchEvent(new win.Event("change", { bubbles: true }));
  };
  const output = () => get("output").querySelector("textarea").value;
  const grid = () =>
    [...get("preview").rows].map((row) => [...row.cells].map((c) => c.textContent));
  // jsdom 的真实 DOM 点击均为不可信事件。单独调用捕获的回调，测试可信分支的业务结果。
  const callbacks = new Map();
  const add = win.EventTarget.prototype.addEventListener;
  win.EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (this.id?.startsWith("bt-tables-")) callbacks.set(this.id + type, fn);
    return add.call(this, type, fn, opts);
  };
  const invoke = (id, type = "click") =>
    callbacks.get("bt-tables-" + id + type)({
      isTrusted: true,
      preventDefault() {},
      clientX: 40,
      clientY: 60,
    });
  const writes = [], downloads = [], revoked = [], blobs = [];
  win.navigator.clipboard = { writeText: (text) => writes.push(text) };
  win.Blob = Blob;
  win.URL.createObjectURL = (blob) => "blob:local-" + blobs.push(blob);
  win.URL.revokeObjectURL = (url) => revoked.push(url);
  win.HTMLAnchorElement.prototype.click = function () {
    downloads.push([this.download, this.href, this.isConnected]);
  };
  try {
    globalThis.BrowserToolboxPageTables.open(ctx);
    await test({
      ctx,
      get,
      change,
      output,
      grid,
      win,
      doc,
      root,
      host,
      shadow,
      invoke,
      writes,
      downloads,
      revoked,
      blobs,
    });
  } finally {
    abort.abort();
    win.close();
  }
}

const parse = (value, delimiter = "\t") =>
  globalThis.BrowserToolboxTableTool.parseDelimited(value, delimiter);

Deno.test("网页表格按行组展开合并单元格，隐藏行占用原始跨度，多层表头按列合并", async () => {
  await fixture(
    `
    <table><caption>销量</caption>
      <thead><tr><th rowspan=2>区域</th><th colspan=2>数量</th></tr>
        <tr><th>一月</th><th>二月</th></tr></thead>
      <tbody>
        <tr><td rowspan=3>东</td><td>10</td><td>11</td></tr>
        <tr hidden><td>不可见</td><td>不可见</td></tr>
        <tr><td colspan=2>12</td></tr>
        <tr><td>西</td><td>20</td><td>21</td></tr>
      </tbody>
      <tbody style="display:none"><tr><td>不可见</td></tr></tbody>
      <tbody>
        <tr><td rowspan=0>南</td><td>30</td><td>31</td></tr>
        <tr><td>32</td><td>33</td></tr>
      </tbody>
      <tfoot><tr><td>总计</td><td>104</td><td>96</td></tr></tfoot>
    </table>`,
    ({ get, change, output, grid, root }) => {
      assert.match(get("source").options[0].textContent, /销量/);
      const expected = [
        ["区域", "数量", ""],
        ["", "一月", "二月"],
        ["东", "10", "11"],
        ["", "12", ""],
        ["西", "20", "21"],
        ["南", "30", "31"],
        ["", "32", "33"],
        ["总计", "104", "96"],
      ];
      assert.deepEqual(grid(), expected);
      assert.deepEqual(parse(output()), expected);
      assert.equal(get("info").textContent, "pageTablesSize 8 3");
      assert.match(root.textContent, /pageTablesHidden 2/);
      assert.match(root.textContent, /pageTablesMerged 5/);
      change("format", "json");
      assert.equal(get("header").checked, true);
      assert.deepEqual(JSON.parse(output())[0], {
        区域: "东",
        "数量 / 一月": "10",
        "数量 / 二月": "11",
      });
      assert.equal(JSON.parse(output()).length, 6);
      change("header", false);
      assert.deepEqual(JSON.parse(output())[0], {
        column_1: "区域",
        column_2: "数量",
        column_3: "",
      });
    },
  );
});

Deno.test("仅读取可见文本，排除编辑区、隐藏行、脚本和表单，嵌套表格可独立选择", async () => {
  await fixture(
    `
    <style>.gone {display:none}</style>
    <div class=gone><table><tr><td>秘密</td></tr></table></div>
    <div contenteditable><table><tr><td>秘密</td></tr></table></div>
    <details><table><tr><td>秘密</td></tr></table></details>
    <table>
      <caption aria-hidden=true>秘密</caption>
      <tr><td>甲<span hidden>秘密</span><i style="opacity:0">秘密</i><br>乙
        <span class=gone>秘密</span><script>秘密</script><style>/*秘密*/</style>
        <input value="秘密"><textarea>秘密</textarea><select><option>秘密</option></select>
        <div role=textbox>秘密</div><div contenteditable>秘密</div>
        <a href="/秘密"><b>&lt;img&gt;</b></a>
        <table><tr><td>内表</td></tr></table></td>
        <td><div>一</div><div>二</div></td><td style="visibility:hidden">秘密</td>
      </tr>
      <tr aria-hidden=true><td>秘密</td></tr>
      <tr style="visibility:collapse"><td>秘密</td></tr>
      <tr class=gone><td>秘密</td></tr>
    </table>`,
    ({ root, get, change, grid, output }) => {
      assert.equal(get("source").options.length, 2);
      assert.deepEqual(grid(), [["甲\n乙 <img>", "一\n二", ""]]);
      assert.doesNotMatch(root.textContent + output(), /秘密|内表/);
      assert.equal(root.querySelector("img,a,script,iframe"), null);
      change("source", "1");
      assert.deepEqual(grid(), [["内表"]]);
    },
  );
});

Deno.test("表格跳过零尺寸裁剪区和组件后备内容，不影响正常裁剪容器内的文字", async () => {
  await fixture(
    `<div style="height:0;overflow:hidden"><table><tr><td>隐藏表</td></tr></table></div>
    <section><table><tr><td>隐藏组件表</td></tr></table></section>
    <table>
      <caption>可见标题<span style="overflow-y:clip;height:0">隐藏标题</span></caption>
      <tr><td>甲<div style="height:0;overflow:hidden">隐藏文本</div><x-cell>隐藏后备</x-cell></td>
      <td style="width:0;overflow-x:clip">隐藏列值</td>
      <td><span id="normal" style="overflow:hidden">乙</span></td></tr>
    </table>`,
    async ({ doc, get, root, grid, invoke, writes, blobs }) => {
      doc.querySelector("section").attachShadow({ mode: "open" }).textContent = "组件";
      doc.querySelector("x-cell").attachShadow({ mode: "open" }).textContent = "组件";
      doc.getElementById("normal").getBoundingClientRect = () => ({ width: 40, height: 20 });
      get("refresh").click();
      assert.equal(get("source").options.length, 1);
      assert.deepEqual(grid(), [["甲", "", "乙"]]);
      assert.match(get("source").textContent, /可见标题/);
      assert.doesNotMatch(root.textContent, /隐藏|组件/);
      await invoke("copy");
      invoke("download");
      assert.deepEqual(writes, ["甲\t\t乙"]);
      assert.equal(await blobs[0].text(), writes[0]);
    },
  );
});

Deno.test("TSV 和 CSV 保留引号、制表符和换行，阻止公式前缀，JSON 不改原值", async () => {
  await fixture(
    `
    <table>
      <tr><th>名称</th><th>数值</th><th>备注</th></tr>
      <tr><td>=1+1</td><td>+2</td><td>含,引号"和<br>换行</td></tr>
      <tr><td>－3</td><td>\u200b@风险</td><td style="white-space:pre">前\t=1\n  -2</td></tr>
      <tr><td>@求和</td><td>-42</td><td>原值</td></tr>
    </table>`,
    ({ get, change, output }) => {
      const expected = [
        ["名称", "数值", "备注"],
        ["'=1+1", "'+2", '含,引号"和\n换行'],
        ["'－3", "'\u200b@风险", "前\t'=1\n'  -2"],
        ["'@求和", "'-42", "原值"],
      ];
      assert.deepEqual(parse(output()), expected);
      assert.equal(get("note").textContent, "pageTablesProtected 7");
      change("format", "csv");
      assert.deepEqual(parse(output(), ","), expected);
      assert.equal(get("note").hidden, false);
      change("format", "json");
      assert.equal(get("note").hidden, true);
      assert.deepEqual(JSON.parse(output())[1], {
        名称: "－3",
        数值: "\u200b@风险",
        备注: "前\t=1\n  -2",
      });
      assert.equal(JSON.parse(output())[0].名称, "=1+1");
    },
  );
});

Deno.test("Markdown 转义列分隔和页面标记，JSON 与 SQL 复用表格工具处理重复列和引号", async () => {
  await fixture(
    `
    <table>
      <tr><th>名\u0060称</th><th>名\u0060称</th><th></th></tr>
      <tr><td>A\\|B<br>C</td><td>O'Reilly</td><td>![图](path)&lt;img&gt;</td></tr>
    </table>`,
    ({ get, change, output }) => {
      change("format", "markdown");
      assert.ok(output().includes("A" + "\\".repeat(3) + "|B<br>C"));
      assert.doesNotMatch(output(), /!\[|<img>/);
      change("format", "json");
      assert.deepEqual(JSON.parse(output()), [
        { "名\u0060称": "A\\|B\nC", "名\u0060称_2": "O'Reilly", column_3: "![图](path)<img>" },
      ]);
      change("format", "sql");
      assert.match(output(), /^INSERT INTO/);
      assert.ok(output().includes("名\u0060\u0060称_2"));
      assert.ok(output().includes("'O''Reilly'"));
      assert.equal(get("note").textContent, "pageTablesSqlHint");
    },
  );
});

Deno.test("无表头和单行表默认不丢数据，切换无效输出会清除旧值并允许恢复", async () => {
  await fixture("<table><tr><th scope=row>行名</th><td>内容</td></tr></table>", ({
    get,
    output,
    change,
  }) => {
    change("format", "json");
    assert.equal(get("header").checked, false);
    assert.deepEqual(JSON.parse(output()), [{ column_1: "行名", column_2: "内容" }]);
    change("format", "sql");
    assert.ok(output().includes("('行名', '内容')"));
    change("header", true);
    assert.equal(get("status").textContent, "pageTablesNoRows");
    assert.equal(output(), "");
    assert.equal(get("copy").disabled, true);
    assert.equal(get("download").disabled, true);
    change("header", false);
    assert.equal(get("copy").disabled, false);
    assert.ok(output().includes("('行名', '内容')"));
  });
});

Deno.test("无表格时支持手动刷新，来源变动后只复制已预览的快照，再次刷新清除失效结果", async () => {
  await fixture("<div role=grid><span role=row>虚拟列表</span></div>", async ({
    doc,
    get,
    invoke,
    writes,
    output,
  }) => {
    assert.equal(get("status").textContent, "pageTablesEmpty");
    assert.equal(get("copy").disabled, true);
    assert.equal(get("source").disabled, true);
    const table = doc.createElement("table");
    const cell = table.insertRow().insertCell();
    cell.textContent = "第一次";
    doc.body.append(table);
    assert.equal(output(), "");
    get("refresh").click();
    assert.equal(output(), "第一次");
    cell.textContent = "第二次";
    await invoke("copy");
    assert.deepEqual(writes, ["第一次"]);
    get("refresh").click();
    assert.equal(output(), "第二次");
    table.remove();
    get("refresh").click();
    assert.equal(output(), "");
    assert.equal(get("preview").rows.length, 0);
    assert.equal(get("download").disabled, true);
    await invoke("copy");
    assert.deepEqual(writes, ["第一次"]);
  });
});

Deno.test("网页已改址、不可见或面板脱离时，表格导出前关闭并清空原预览", async () => {
  for (const action of ["copy", "download"]) {
    for (
      const invalidate of [
        ({ win }) => win.history.pushState({}, "", "/new"),
        ({ doc }) => Object.defineProperty(doc, "hidden", { value: true }),
        ({ doc }) => Object.defineProperty(doc, "prerendering", { value: true }),
        ({ host }) => host.remove(),
      ]
    ) {
      await fixture("<table><tr><td>原值</td></tr></table>", async (f) => {
        const text = f.get("output").querySelector("textarea");
        assert.equal(text.value, "原值");
        invalidate(f);
        await f.invoke(action);
        assert.deepEqual([f.writes, f.blobs, f.downloads], [[], [], []]);
        assert.equal(f.ctx.signal.aborted, true);
        assert.equal(text.value, "");
      });
    }
  }
});

Deno.test("原表已失效或导出选项与预览快照不一致时拒绝复制和下载，允许重新扫描", async () => {
  for (
    const invalidate of [
      ({ doc }) =>
        doc.querySelector("table").replaceWith(doc.querySelector("table").cloneNode(true)),
      ({ doc }) => doc.querySelector("table").hidden = true,
      ({ get }) => get("source").selectedIndex = 1,
      ({ get }) => get("format").value = "json",
      ({ get }) => get("output").querySelector("textarea").value = "不一致",
    ]
  ) {
    await fixture(
      "<table><tr><td>表一</td></tr></table><table><tr><td>表二</td></tr></table>",
      async (f) => {
        invalidate(f);
        await f.invoke("copy");
        f.invoke("download");
        assert.deepEqual([f.writes, f.blobs, f.downloads], [[], [], []]);
        assert.equal(f.output(), "");
        assert.equal(f.get("status").textContent, "pageTablesUnavailable");
        f.get("refresh").click();
        assert.ok(f.output());
        f.invoke("download");
        assert.equal(await f.blobs[0].text(), f.output());
      },
    );
  }
});

Deno.test("复制请求等待期间改址，不再选中旧文本或显示复制结果", async () => {
  await fixture("<table><tr><td>原值</td></tr></table>", async (f) => {
    const clipboard = Promise.withResolvers();
    f.win.navigator.clipboard.writeText = () => clipboard.promise;
    const output = f.get("output"), text = output.querySelector("textarea");
    const pending = f.invoke("copy");
    f.win.history.replaceState({}, "", "/new");
    clipboard.reject(new Error("不可用"));
    await pending;
    assert.equal(f.ctx.signal.aborted, true);
    assert.equal(output.open, false);
    assert.equal(text.value, "");
  });
});

Deno.test("预览截断有提示，复制和导出仍含完整表格；重叠、超预算、不可见时拒绝导出", async () => {
  const large = Array.from(
    { length: 21 },
    (_, i) => "<tr>" + "<td>值</td>".repeat(16) + "<td>" + i + "甲".repeat(400) + "</td></tr>",
  ).join("");
  await fixture(
    `
    <table>${large}</table>
    <table><tr><td>甲</td><td rowspan=2>乙</td></tr><tr><td colspan=2>丙</td></tr></table>
    <table><tr><td colspan=1000>甲</td><td>乙</td></tr></table>
    <table><tr hidden><td>隐藏</td></tr></table>
    <table><tr><td>原值</td></tr></table>`,
    async ({
      doc,
      get,
      grid,
      output,
      root,
      change,
      invoke,
      writes,
      blobs,
    }) => {
      assert.equal(grid().length, 20);
      assert.equal(grid()[0].length, 16);
      assert.match(root.textContent, /pageTablesClipped 20 16/);
      assert.equal(parse(output())[20][16], "20" + "甲".repeat(400));
      await invoke("copy");
      invoke("download");
      assert.equal(writes[0], output());
      assert.equal(await blobs[0].text(), output());
      doc.querySelectorAll("table")[4].remove();
      for (
        const [id, error] of [
          ["1", "pageTablesOverlap"],
          ["2", "pageTablesLimit"],
          ["3", "pageTablesUnavailable"],
          ["4", "pageTablesUnavailable"],
        ]
      ) {
        change("source", id);
        assert.equal(get("status").textContent, error);
        assert.equal(output(), "");
        assert.equal(get("copy").disabled, true);
        assert.equal(get("download").disabled, true);
        assert.deepEqual(grid(), []);
      }
      change("source", "0");
      assert.equal(parse(output()).length, 21);
    },
  );
});

Deno.test("在页面点选只命中点击处的表格，取消和中止恢复面板宽度、焦点及原始网页", async () => {
  await fixture(
    `
    <table><tr><td>第一张</td></tr></table>
    <table><tr><td><a href="#other">第二张</a></td></tr></table>`,
    ({
      doc,
      get,
      output,
      ctx,
      host,
      root,
      shadow,
      invoke,
    }) => {
      const original = doc.body.innerHTML;
      const width = () => host.style.getPropertyValue("--bt-panel-width");
      assert.equal(host.shadowRoot, null);
      assert.deepEqual(Object.keys(globalThis.BrowserToolboxPageTables), ["open"]);
      assert.ok(Object.isFrozen(globalThis.BrowserToolboxPageTables));
      globalThis.BrowserToolboxPageTables.open(ctx);
      assert.equal(root.querySelectorAll("#bt-tables-source").length, 1);
      assert.equal(output(), "第一张");
      get("pick").click();
      assert.equal(width(), "270px");
      assert.equal(shadow.activeElement, get("cancel"));
      get("cancel").click();
      assert.equal(width(), "740px");
      assert.equal(shadow.activeElement, get("pick"));
      assert.equal(output(), "第一张");
      get("pick").click();
      doc.elementsFromPoint = () => [host, doc.body];
      invoke("shield");
      assert.equal(width(), "270px");
      doc.elementsFromPoint = () => [host, doc.querySelector("a"), doc.body];
      invoke("shield", "pointermove");
      assert.equal(get("outline").hidden, false);
      get("shield").click();
      assert.equal(output(), "第一张");
      invoke("shield");
      assert.equal(output(), "第二张");
      assert.equal(get("source").selectedIndex, 1);
      assert.equal(doc.location.hash, "");
      assert.equal(width(), "740px");
      get("pick").click();
      const raw = get("output").querySelector("textarea");
      ctx.close();
      assert.equal(width(), "740px");
      assert.equal(host.style.getPropertyPriority("--bt-panel-width"), "important");
      assert.equal(root.childNodes.length, 0);
      assert.equal(raw.value, "");
      assert.equal(doc.body.innerHTML, original);
      globalThis.BrowserToolboxPageTables.open(ctx);
      assert.equal(root.childNodes.length, 0);
    },
  );
});

Deno.test("点选时 Esc 仅取消点选，焦点回到网页也能取消，外壳随后独立处理 Esc", async () => {
  await fixture("<table><tr><td>原值</td></tr></table>", (f) => {
    const { win, doc, shadow, ctx, get } = f;
    const escape = (target, extra = {}) => {
      const event = new win.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        composed: true,
        cancelable: true,
        ...extra,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    // 外壳在影子根的冒泡阶段处理关闭。退出点选的那次按键不应传到这里。
    shadow.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) ctx.close();
    });
    for (const targetType of ["panel", "shadow", "page"]) {
      get("pick").click();
      const cancel = get("cancel");
      if (targetType === "page") cancel.blur();
      const target = targetType === "page" ? doc.body : cancel;
      assert.equal(escape(target, { isComposing: true }), false);
      assert.equal(escape(target, { key: "Tab" }), false);
      assert.equal(escape(target, { composed: targetType !== "shadow" }), true);
      assert.equal(ctx.signal.aborted, false);
      assert.ok(get("shield").closest("[hidden]"));
      assert.equal(shadow.activeElement, get("pick"));
      assert.equal(f.output(), "原值");
      assert.equal(escape(doc.body), false);
    }
    escape(get("pick"));
    assert.equal(ctx.signal.aborted, true);
  });
});

Deno.test("外壳先关闭后，点选监听不抢按键、不复原焦点、不重新绘制", async () => {
  await fixture("<table><tr><td>原值</td></tr></table>", (f) => {
    const { win, doc, get, ctx, shadow, root } = f;
    win.addEventListener("keydown", ctx.close, { capture: true, once: true });
    get("pick").click();
    const pick = get("pick");
    let focusCount = 0;
    pick.focus = () => focusCount++;
    const event = new win.KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
      bubbles: true,
      composed: true,
    });
    doc.body.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
    assert.equal(focusCount, 0);
    assert.equal(ctx.signal.aborted, true);
    assert.equal(shadow.activeElement, null);
    assert.equal(root.childElementCount, 0);
  });
});

Deno.test("合成点击不得写剪贴板或下载，可信分支使用内存文本与本地文件，关闭即释放", async () => {
  await fixture("<table><tr><td>=1</td></tr></table>", async ({
    ctx,
    get,
    doc,
    change,
    invoke,
    writes,
    downloads,
    blobs,
    revoked,
    output,
  }) => {
    get("copy").click();
    get("download").click();
    assert.deepEqual([writes, downloads, blobs], [[], [], []]);
    await invoke("copy");
    assert.deepEqual(writes, ["'=1"]);
    assert.equal(get("status").textContent, "pageTablesCopied");
    for (
      const [kind, ext, mime] of [
        ["tsv", "tsv", "text/tab-separated-values"],
        ["csv", "csv", "text/csv"],
        ["markdown", "md", "text/markdown"],
        ["json", "json", "application/json"],
        ["sql", "sql", "application/sql"],
      ]
    ) {
      change("format", kind);
      invoke("download");
      assert.equal(await blobs.at(-1).text(), output());
      assert.equal(blobs.at(-1).type, mime + ";charset=utf-8");
      assert.deepEqual(downloads.at(-1), ["table." + ext, "blob:local-" + blobs.length, false]);
      assert.equal(doc.querySelector("[download]"), null);
      assert.equal(get("status").textContent, "pageTablesDownloading");
    }
    ctx.close();
    assert.deepEqual(revoked, downloads.map((entry) => entry[1]));
    assert.equal(get("output"), null);
  });
});

Deno.test("剪贴板不可用时选中导出文本，切换或关闭后忽略迟到的复制回执", async () => {
  await fixture("<table><tr><td>文字</td></tr></table>", async ({
    win,
    get,
    change,
    invoke,
    output,
    ctx,
  }) => {
    win.navigator.clipboard = undefined;
    await invoke("copy");
    const raw = get("output").querySelector("textarea");
    assert.equal(get("output").open, true);
    assert.equal(raw.readOnly, true);
    assert.equal(raw.selectionStart, 0);
    assert.equal(raw.selectionEnd, output().length);
    assert.equal(get("status").textContent, "pageTablesManual");
    let finish;
    win.navigator.clipboard = { writeText: () => new Promise((resolve) => finish = resolve) };
    const first = invoke("copy");
    change("format", "json");
    finish();
    await first;
    const status = get("status");
    assert.equal(status.textContent, "");
    const second = invoke("copy");
    ctx.close();
    finish();
    await second;
    assert.equal(status.textContent, "");
    assert.equal(raw.value, "");
  });
});

Deno.test("隐藏列和折叠列组不读取内容，跨列标题与可见列对齐，移入其他树后拒绝取表", async () => {
  await fixture(
    `
    <table>
      <colgroup><col style="visibility:collapse"><col span=2></colgroup>
      <colgroup span=2 hidden></colgroup>
      <tr><th colspan=3>成绩</th><th colspan=2>私密</th></tr>
      <tr><td>私密</td><td>88</td><td>99</td><td>私密</td><td>私密</td></tr>
    </table>`,
    ({ doc, grid, change, output, get }) => {
      assert.deepEqual(grid(), [["成绩", ""], ["88", "99"]]);
      change("format", "json");
      assert.deepEqual(JSON.parse(output()), [{ 成绩: "88", 成绩_2: "99" }]);
      const container = doc.createElement("div");
      doc.body.append(container);
      container.attachShadow({ mode: "closed" }).append(doc.querySelector("table"));
      change("source", "0");
      assert.equal(output(), "");
      assert.equal(get("status").textContent, "pageTablesUnavailable");
    },
  );
});

Deno.test("深层节点、超长源文本与补齐后过大的网格均在生成预览前停止", async () => {
  await fixture("<table><tr><td>原值</td></tr></table>", ({ doc, get, output }) => {
    const table = doc.querySelector("table");
    const cell = table.rows[0].cells[0];
    let parent = cell;
    for (let i = 0; i < 81; i++) {
      const span = doc.createElement("span");
      parent.append(span);
      parent = span;
    }
    const reject = () => {
      get("refresh").click();
      assert.equal(get("status").textContent, "pageTablesLimit");
      assert.equal(output(), "");
      assert.equal(get("copy").disabled, true);
      assert.equal(get("download").disabled, true);
    };
    reject();
    cell.textContent = "A".repeat(2 * 1024 * 1024 + 1);
    reject();
    cell.textContent = "甲";
    cell.colSpan = 1000;
    for (let i = 0; i < 50; i++) table.insertRow().insertCell().textContent = "乙";
    reject();
  });
});

Deno.test("扫描列表有上限，仍能点选后续表格并保持选中状态刷新", async () => {
  const html = "<table><tr><td>前面的表</td></tr></table>".repeat(200) +
    "<table><tr><td>最后一张表</td></tr></table>";
  await fixture(html, ({ doc, root, get, invoke, output }) => {
    assert.equal(get("source").options.length, 200);
    assert.match(root.textContent, /pageTablesListLimit 200/);
    const last = doc.querySelectorAll("td")[200];
    doc.elementsFromPoint = () => [last];
    get("pick").click();
    invoke("shield");
    assert.equal(output(), "最后一张表");
    last.textContent = "新的内容";
    get("refresh").click();
    assert.equal(output(), "新的内容");
    assert.equal(get("source").selectedIndex, 200);
  });
});
