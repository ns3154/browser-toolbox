// SPDX-License-Identifier: GPL-3.0-or-later
// 仅由 Q 在隔离浏览器调用。输入均为固定的合成样例，不改动工具启用状态。
export async function run(ctx) {
  const { page } = ctx;
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("02");
  const source = ".s02-source", result = ".s02-result";
  await page.waitForSelector(source, { visible: true });
  const read = () => page.$eval(result, (el) => el.textContent);
  const measure = (label, fn) => ctx.measure(label, fn);
  const input = async (text) => {
    await page.focus(source);
    await measure("选择原稿", () => page.$eval(source, (el) => el.select()));
    await measure("sendCharacter " + text.length, () => page.keyboard.sendCharacter(text));
    ctx.equal(
      await measure("原稿读回", () => page.$eval(source, (el) => el.value)),
      text,
      "原始输入保持不变",
    );
  };
  const ready = async () => {
    await measure("等待结果可复制", () => page.waitForSelector("#s02-copy:enabled"));
    await measure(
      "结果双帧",
      () =>
        page.evaluate(() =>
          new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
        ),
    );
    return measure("结果读回", read);
  };
  const shot = async (id, state, fixture, action, expected) => {
    const narrow = state === "long-line" || state === "wrapped";
    const width = narrow ? 720 : 1440, height = narrow ? 830 : id === "02a" ? 820 : 900;
    await page.setViewport({ width, height, deviceScaleFactor: narrow ? 1 : 2 });
    await page.evaluate(() =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    const section = state.startsWith("sql-")
      ? "A"
      : state.startsWith("large")
      ? "D"
      : ["stale", "rerun"].includes(state)
      ? "C"
      : "B";
    const difference = id === "02a"
      ? "对应组合图 " + section + " 区，截取此时真实完整工作台，未拼接。待人工复核。"
      : narrow
      ? "720×830 窄窗补充，参照 A5 长行。待人工复核。"
      : "待人工复核";
    await ctx.shot(id, state, {
      fixture,
      entry: "扩展页面直开 pages/tools/index.html?tool=code.format&source=action",
      action,
      expected,
      difference,
    });
  };
  const choose = (kind) => page.click('#s02-language [data-value="' + kind + '"]');
  const java = "// 计算订单合计\nint sum(int a,int b){return a+b;}";
  const pretty = "// 计算订单合计\nint sum(int a, int b) {\n    return a + b;\n}";
  const verify = async (ext, expected) => {
    ctx.equal(
      await ctx.clipboard(() => page.click("#s02-copy")),
      expected,
      "剪贴板逐字核对 " + ext,
    );
    const file = await ctx.download(() => page.click("#s02-download"));
    ctx.assert(
      file.name.endsWith("." + ext) && file.mime.startsWith("text/plain"),
      "实际文件名和类型 " + ext,
    );
    ctx.equal(new TextDecoder().decode(file.bytes), expected, "下载字节回读 " + ext);
  };
  await shot("02", "empty", "无选区", "独立打开", "原稿及结果为空白");
  await input(java);
  ctx.equal(await ready(), pretty, "自动识别并保留注释");
  ctx.equal(
    await page.$eval(".s02-overlay .s02-comment", (el) => el.textContent),
    "// 计算订单合计",
    "左栏注释着色",
  );
  await shot("02", "java", "Java 局部方法", "自动美化", "保留原稿与注释，四空格缩进");
  await verify("java", pretty);
  await input('String status(){return "PAID  120.00";}');
  ctx.assert((await ready()).includes('"PAID  120.00"'), "字符串内部空格保留");
  await input('map.put("a", 1)');
  await ready();
  await shot("02a", "uncertain", "map.put 方法", "自动识别", "提示识别不确定");
  ctx.equal(
    await page.$$eval(
      ".s02-choices button,.s02-choices select",
      (els) => els.map((e) => e.tagName),
    ),
    ["BUTTON", "BUTTON", "SELECT"],
    "三个语言纠正入口",
  );
  await page.click(".s02-choices button:nth-child(2)");
  await ready();
  await input('map.put("b", 2)');
  await ready();
  ctx.assert(
    !!await page.$('#s02-language [data-value="java"][aria-pressed="true"]'),
    "保持 Java 后继续输入",
  );
  await choose("auto");
  await page.waitForSelector("#s02-other", { visible: true });
  await page.select("#s02-other", "css");
  await input("a{color:red}");
  ctx.assert(
    (await ready()).includes("red") &&
      !!await page.$('#s02-language [data-value="css"][aria-pressed="true"]'),
    "其他语言选择 CSS 后继续输入",
  );
  await shot("02a", "other", "CSS", "选择其他语言再输入", "保持 CSS");
  await choose("auto");
  await input('map.put("a", 1)');
  await ready();
  await page.click(".s02-alert .btn-primary");
  await ready();
  await input("const f=()=>{return 42;}");
  const js = await ready();
  ctx.assert(js.includes("return 42;") && js.includes("\n"), "纠正语言后保留 JavaScript");
  ctx.equal(
    await page.$eval('#s02-language [aria-pressed="true"]', (el) => el.dataset.value),
    "javascript",
    "再次输入不抢回自动语言",
  );
  await shot("02a", "corrected", "JavaScript 箭头函数", "手动纠正并继续输入", "保持 JavaScript");
  await verify("js", js);
  await choose("css");
  await input("a{color:red;width:calc(100% - 1px)}");
  const css = await ready();
  ctx.assert(css.includes("calc(100% - 1px)") && css.includes("\n"), "CSS 保留计算表达式");
  await verify("css", css);
  await choose("xml");
  const broken = '<order id="1042">\n  <status>PAID</status>\n  <amount>120.00</order>';
  await input(broken);
  await page.waitForSelector("#s02-locate");
  ctx.equal(await read(), "", "XML 错误清掉过期输出");
  await page.click("#s02-locate");
  ctx.equal(
    await page.$eval(source, (el) => el.selectionStart),
    broken.indexOf("</order>"),
    "定位第三行缺失结束标签",
  );
  await shot("02", "xml-error", "订单 XML", "定位闭合错误", "原稿仍在且禁止下载");
  await page.keyboard.sendCharacter("</amount>");
  const xml = await ready();
  ctx.assert(xml.includes("120.00</amount>"), "修正重算");
  await shot("02", "xml-fixed", "订单 XML", "补标签", "结果恢复");
  await verify("xml", xml);
  await choose("sql");
  await input("select id,amount from orders where status='PAID' limit 20;");
  const sql = await ready();
  ctx.equal(
    sql,
    "SELECT\n    id, amount\nFROM orders\nWHERE status = 'PAID'\nLIMIT 20;",
    "SQL 完整内容",
  );
  await verify("sql", sql);
  const trigger = "#s02-indent-button", menu = "#s02-indent-menu";
  const checkIndent = async (expected, open = false) => {
    ctx.equal(
      await page.evaluate(() => {
        const t = document.querySelector("#s02-indent-button"),
          m = document.querySelector("#s02-indent-menu"),
          s = document.querySelector("#s02-indent");
        return [
          s.value,
          t.getAttribute("aria-expanded"),
          !m.hidden,
          t.textContent.startsWith(s.selectedOptions[0].textContent),
          t.getAttribute("aria-label").includes(s.selectedOptions[0].textContent),
          Array.from(m.querySelectorAll('[aria-selected="true"]'), (e) => e.dataset.value),
          document.activeElement === (m.hidden ? t : m.querySelector('[aria-selected="true"]')),
        ];
      }),
      [expected, String(open), open, true, true, [expected], true],
      "缩进回显、唯一选择与焦点 " + expected,
    );
  };
  await page.click(trigger);
  await checkIndent("4", true);
  ctx.equal(
    await page.$$eval(menu + ' [role="option"]', (els) => els.map((e) => e.dataset.value)),
    ["2", "4", "8", "tab"],
    "可见菜单四档",
  );
  await shot("02a", "sql-menu", "SQL", "展开缩进", "四档缩进与四空格选中");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await checkIndent("4");
  const pick = async (indent, key) => {
    await page.click(trigger);
    if (key) {
      await page.keyboard.press(key);
      ctx.equal(
        await page.evaluate(() => document.activeElement.dataset.value),
        indent,
        "方向键定位",
      );
      await page.keyboard.press("Enter");
    } else await page.click(menu + ' [data-value="' + indent + '"]');
    await checkIndent(indent);
  };
  for (const indent of ["2", "4", "8", "tab"]) {
    await pick(indent, indent === "2" ? "ArrowUp" : indent === "8" ? "ArrowDown" : null);
    const output = await ready();
    ctx.assert(
      output.includes("\n" + (indent === "tab" ? "\t" : " ".repeat(Number(indent))) + "id, amount"),
      "缩进 " + indent,
    );
    await shot("02a", "sql-" + indent, "订单查询", "调整缩进 " + indent, "SQL 缩进和大写保持");
  }
  for (const mode of ["lower", "keep", "upper"]) {
    await page.click('#s02-case [data-value="' + mode + '"]');
    const output = await ready();
    ctx.assert(
      output.startsWith(mode === "upper" ? "SELECT" : "select") && output.includes("'PAID'"),
      "只改变关键字",
    );
    await shot("02a", "sql-" + mode, "订单查询", "切换关键字大小写", "字符串不变");
  }
  await pick("4");
  await choose("java");
  await input(java);
  await ready();
  await page.click("#s02-auto");
  await input("int sum(int a,int b,int c){return a+b+c;}");
  for (const id of ["copy", "download"]) {
    ctx.assert(await page.$eval("#s02-" + id, (el) => el.disabled), "过期禁用 " + id);
  }
  await page.waitForSelector(".s02-added", { visible: true });
  ctx.assert(await page.$eval(".s02-result.s02-stale", (e) => e.inert), "过期结果禁止交互");
  await shot("02a", "stale", "三参数 sum", "手动模式改稿", "旧结果过期");
  await measure("手动美化按钮", () => page.click("#s02-format"));
  const updated = await ready();
  ctx.assert(updated.includes("return a + b + c;"), "手动重算三参数方法");
  await page.waitForSelector(".s02-updated", { visible: true });
  await shot("02a", "rerun", "三参数 sum", "重新美化", "实际结果可复制下载");
  ctx.equal(await ctx.clipboard(() => page.click("#s02-copy")), updated, "手动重算后复制新稿");
  await pick("tab", "End");
  await page.click("#s02-auto");
  const large = Array.from(
    { length: 4820 },
    (_, i) =>
      i === 1023 ? "public Response handle(Request req){return Response.ok(req);}" : "// " + i,
  ).join("\n");
  await input(large);
  ctx.assert(await page.$eval("#s02-auto", (e) => e.disabled && !e.checked), "大文本自动转为手动");
  await measure("手动美化按钮", () => page.click("#s02-format"));
  ctx.assert((await ready()).includes("\treturn Response.ok(req);"), "大文本 Tab 排版");
  await measure("结果滚动和行号", async () => {
    await page.$eval(result, (e) => {
      e.scrollTop = 1023 * 26;
    });
    await page.waitForFunction(() =>
      document.querySelector(".result .s02-numbers").textContent.includes("1024")
    );
  });
  const readScroll = () =>
    page.evaluate(() =>
      [".s02-source", ".s02-result"].map((sel) => {
        const el = document.querySelector(sel);
        return {
          top: el.scrollTop,
          left: el.scrollLeft,
          range: el.scrollWidth - el.clientWidth,
          first: el.parentElement.querySelector(".s02-numbers").textContent.split("\n")[0],
        };
      })
    );
  console.log("仅结果滚动", await readScroll());
  await shot("02a", "large", "4820 行 Java", "手动排版并滚至 1024 行", "Tab 缩进与固定行号");
  await measure("原稿滚动和动态着色", async () => {
    await page.$eval(source, (e) => e.scrollTop = 1023 * 26);
    await page.waitForFunction(() =>
      Array.from(document.querySelectorAll(".s02-numbers")).every((n) =>
        n.textContent.includes("1024")
      ) && document.querySelector(".s02-result .s02-block .s02-class")
    );
  });
  const positions = await readScroll();
  console.log("双栏滚动", positions);
  ctx.assert(
    positions.every((p) => p.top === 1023 * 26 && p.left === 0 && p.range >= 0),
    "双栏滚至第 1024 行",
  );
  const classes = await page.$$eval(
    ".s02-result .s02-class",
    (els) => els.map((e) => e.textContent),
  );
  ctx.assert(["Request", "Response"].every((k) => classes.includes(k)), "滚入可见区的类名着色");
  await shot("02a", "large-both", "4820 行 Java", "双栏定位 1024", "固定行号与动态分块");
  await choose("javascript");
  const long = "// 例\n".repeat(1023) +
    'load({status:"PAID",limit:100,expand:["buyer","invoice","items"],sort:"created_at",direction:"desc",includeRefunds:false});';
  await input(long);
  await measure("手动美化按钮", () => page.click("#s02-format"));
  await ready();
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  await page.click("#s02-scroll");
  ctx.equal(
    await ctx.clipboard(() => page.click("#s02-copy-all")),
    long,
    "复制全部代码逐字等于原文",
  );
  await page.$eval(source, (e) => {
    e.scrollLeft = e.scrollWidth;
    e.scrollTop = e.scrollHeight;
  });
  await page.waitForFunction(() => document.querySelector(".s02-source").scrollLeft > 0);
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄窗无整页横滚",
  );
  const [pos] = await readScroll();
  ctx.assert(Math.abs(pos.left - pos.range) < 2 && pos.left > 0, "原文横滚到右端");
  await shot("02", "long-line", "长 JS 第 1024 行", "滚到右端", "行号与操作固定");
  await page.click("#s02-wrap");
  ctx.equal(await page.$eval(source, (e) => e.value), long, "折行不改变正文");
  await shot("02", "wrapped", "长 JS 第 1024 行", "打开折行", "正文与行号保留");
}
