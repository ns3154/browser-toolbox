// SPDX-License-Identifier: GPL-3.0-or-later
// Q 的独立无头队列调用。通过真实 04 和共享目的地选择器进入 03。
export async function run(ctx) {
  const { page } = ctx;
  const sel = (k) => '[data-s03="' + k + '"]';
  const ready = (selector) => page.waitForSelector(selector, { visible: true });
  const press = async (selector) => {
    await ready(selector);
    await page.click(selector);
  };
  const click = (k) => press(sel(k));
  const text = (k) => page.$eval(sel(k), (el) => el.textContent);
  const value = (k) => page.$eval(sel(k), (el) => el.value);
  const fill = async (selector, v) => {
    await ready(selector);
    await page.focus(selector);
    await page.$eval(selector, (el) => el.select());
    if (v) await page.keyboard.sendCharacter(v);
    else await page.keyboard.press("Backspace");
  };
  const expect = async (k, v) => {
    await page.waitForFunction(
      (s, v) => document.querySelector(s)?.textContent === v,
      {},
      sel(k),
      v,
    );
    ctx.equal(await text(k), v, "核对 " + k + " 实际输出");
  };
  let entry = "04 捕获组 → 03";
  const shot = async (id, state, action, expected) => {
    await page.evaluate(() =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );
    await ctx.shot(id, state, {
      fixture: id === "03" ? "合成订单号双名单" : "含空项、前导零和单引号的竖线名单",
      entry,
      action,
      expected,
    });
  };
  const incoming = async (target) => {
    await press(".s04-send:enabled");
    await press('dialog [data-destination="' + target + '"]');
  };
  const returnSource = async () => {
    await press(".studio-navigation .btn-ghost");
    await press("dialog .studio-dialog-buttons .btn-primary");
    await ready(".s04-send:enabled");
  };
  const choose = async (key) => {
    await press('dialog [data-choice="' + key + '"]');
    await press("dialog .studio-dialog-buttons button:last-child");
  };
  const orders = async (sample) => {
    await fill(".s04-sample", sample);
    await page.keyboard.press("Tab");
  };
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await ctx.open("04");
  await orders("ORD-1000");
  await fill(".s04-pattern", "ORD-(\\d{4})");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() =>
    document.querySelector(".s04-extracted")?.textContent === "1000"
  );
  await incoming("new");
  await expect("sql", "IN (1000)");
  await returnSource();
  await orders("ORD-1042 ORD-1048 ORD-1042 ORD-1051");
  await page.waitForFunction(() =>
    document.querySelector(".s04-extracted")?.textContent === "1042\n1048\n1042\n1051"
  );
  await incoming("local");
  await ready('dialog [data-choice="replace"]');
  await page.keyboard.press("Escape");
  await ready(".s04-send:enabled");
  ctx.equal(
    await page.$eval(".s04-extracted", (el) => el.textContent),
    "1042\n1048\n1042\n1051",
    "取消后返回原捕获组",
  );
  await incoming("local");
  await ready('dialog [data-choice="replace"]');
  const saved = await ctx.download(() => page.click("dialog .studio-dialog-buttons .btn-soft"));
  ctx.equal(saved.name, "list-A.json", "结构化稿名称");
  ctx.assert(saved.mime.startsWith("application/json"), "列稿为 JSON");
  ctx.equal(
    JSON.parse(new TextDecoder().decode(saved.bytes)).map((c) => c.value),
    ["1000"],
    "下载只带旧列",
  );
  ctx.equal(await value("A"), "1000", "先下载没有替换");
  await choose("replace");
  await expect("sql", "IN (1042, 1048, 1051)");
  await click("undo");
  await expect("sql", "IN (1000)");
  await returnSource();
  await incoming("local");
  await choose("new");
  await expect("sql", "IN (1042, 1048, 1051)");
  ctx.equal(await value("A"), "1042\n1048\n1042\n1051", "另开保留收到的顺序和重复值");
  await click("editA");
  await press("dialog.studio-guard .btn-danger");
  await page.waitForFunction(() => !document.querySelector('[data-s03="A"]').readOnly);
  await fill(sel("A"), "1042, 1048, 1042, 1051");
  await fill(sel("B"), "1048, 1053");
  await expect("sql", "IN (1042, 1048, 1051)");
  await shot("03", "list-a", "输入两份名单", "A 保序去重为三项，B 两项");
  for (
    const [k, v] of [
      ["Intersection", "1048"],
      ["Union", "1042, 1048, 1051, 1053"],
      ["OnlyB", "1053"],
      ["Difference", "1042, 1051, 1053"],
      ["OnlyA", "1042, 1051"],
    ]
  ) {
    await click(k);
    await expect("joined", v);
    await expect("sql", "IN (" + v + ")");
    await shot("03", k, "切换集合 " + k, v);
  }
  ctx.equal(await ctx.clipboard(() => click("copyList")), "1042\n1051", "独立列表");
  ctx.equal(await ctx.clipboard(() => click("copyJoined")), "1042, 1051", "独立拼接文本");
  const file = await ctx.download(() => click("export"));
  ctx.equal(file.name, "result.txt", "集合文件名");
  ctx.assert(file.mime.startsWith("text/plain"), "集合为纯文本");
  ctx.equal(new TextDecoder().decode(file.bytes), "1042, 1051", "导出仅 A 有的两项");
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄窗无整页水平溢出",
  );
  await shot("03", "narrow", "缩窄至 720 像素", "纵向排列且可以滚动");
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await shot("03", "dark", "切换系统深色偏好", "检查暗色下数字、焦点与标记");
  await page.emulateMediaFeatures([]);
  await click("clearB");
  await press("dialog.studio-guard .btn-danger");
  await page.waitForFunction(() => document.querySelector('[data-s03="B"]').value === "");
  await page.setViewport({ width: 1440, height: 704, deviceScaleFactor: 2 });
  await click("ListA");
  await page.select(sel("scope"), "ListA");
  await page.select(sel("split"), "Custom");
  const raw = "001042||O'Neil|001042";
  await fill(sel("A"), raw);
  await expect("joined", "001042, O'Neil");
  ctx.assert(await page.$eval(sel("copySql"), (el) => el.disabled), "数字模式拒绝非数字");
  await shot("03a", "invalid-number", "选择数字", "提示前导零和非数字");
  await click("String");
  const sql = "IN ('001042', 'O''Neil')";
  await expect("sql", sql);
  await shot("03a", "escaped", "切换字符串", "前导零保留，单引号成对");
  await click("filter");
  await fill(sel("term"), "Neil");
  await page.waitForFunction(() =>
    document.querySelector('[data-s03="preview"] code:last-child')?.textContent === "IN ('O''Neil')"
  );
  ctx.assert(
    await page.$eval(
      sel("steps"),
      (tbody) =>
        tbody.querySelector('[data-step="Drop"]')?.cells[1].textContent === "4 → 3" &&
        tbody.querySelector('[data-step="Unique"]')?.cells[1].textContent === "3 → 2",
    ),
    "去空与去重逐步计数",
  );
  await shot("03a", "preview", "输入 Neil 暂不应用", "预览一项，右侧和复制仍为两项");
  ctx.equal(await ctx.clipboard(() => click("copySql")), sql, "预览不更新复制结果");
  await click("cancel");
  await expect("sql", sql);
  await click("filter");
  await fill(sel("term"), "Neil");
  await press(sel("apply") + ":enabled");
  await expect("sql", "IN ('O''Neil')");
  ctx.equal(await value("A"), raw, "原稿未改写");
  await shot("03a", "applied", "确认应用", "仅保留一项");
  await click("undo");
  await expect("sql", sql);
  await shot("03a", "undo", "撤销应用", "恢复两项");
  await click("send");
  await press('dialog [data-destination="new"]');
  await page.waitForFunction((s) => document.querySelector(".s02-source")?.value === s, {}, sql);
  ctx.equal(await page.$eval(".s02-source", (el) => el.value), sql, "仅 SQL 片段送达 02");

  // 保留原链路的所有断言和镜头。新开独立入口，不能隐藏或删改来源条。
  await press(".s02-source");
  const leave = new Promise((resolve, reject) => {
    page.once("dialog", async (dialog) => {
      try {
        ctx.equal(dialog.type(), "beforeunload", "离开测试稿只确认原生离开提示");
        await dialog.accept();
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await Promise.all([leave, ctx.open("03")]);
  entry = "独立打开 03";
  await ready(sel("A"));
  ctx.equal(await value("A"), "", "独立入口没有残留稿");
  ctx.assert(
    await page.$eval(".origin-strip", (e) => !e.getClientRects().length),
    "独立入口无来源条",
  );
  const a = "1042, 1048, 1042, 1051";
  await fill(sel("A"), a);
  await fill(sel("B"), "1048, 1053");
  await expect("sql", "IN (1042, 1048, 1051)");
  await click("OnlyA");
  await expect("sql", "IN (1042, 1051)");
  await shot("03", "standalone", "双名单选择仅 A 有", "无返回条，第二个 1042 完整着色");
  const verify = async (key, start, end, rawValue) => {
    await page.$eval(sel(key), (el) => el.scrollIntoView({ block: "nearest" }));
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const data = await page.$eval(sel(key), async (area) => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      const layer = area.previousElementSibling;
      const mark = layer.querySelector("mark");
      const style = (e) => {
        const c = getComputedStyle(e);
        return [
          "fontFamily",
          "fontSize",
          "lineHeight",
          "letterSpacing",
          "tabSize",
          "whiteSpace",
          "overflowWrap",
          "textIndent",
          "paddingLeft",
          "paddingTop",
          "fontWeight",
        ].map((k) => c[k]);
      };
      const rects = Array.from(
        mark.getClientRects(),
        (r) => [r.left, r.right, r.top + r.height / 2],
      );
      const range = document.createRange();
      range.selectNodeContents(layer);
      range.setEndBefore(mark);
      const from = range.toString().length;
      return {
        same: area.value === layer.textContent,
        hidden: layer.getAttribute("aria-hidden"),
        range: [from, from + mark.textContent.length, mark.textContent],
        count: layer.querySelectorAll("mark").length,
        editor: style(area),
        mirror: style(layer),
        origin: [area.getBoundingClientRect().left, area.getBoundingClientRect().top],
        layerOrigin: [layer.getBoundingClientRect().left, layer.getBoundingClientRect().top],
        frame: equality(area),
        other: equality(layer),
        emphasis: getComputedStyle(mark).color !== getComputedStyle(layer).color &&
          getComputedStyle(mark).textShadow !== "none",
        rects,
      };
      function equality(el) {
        return [el.clientWidth, el.clientHeight, el.scrollLeft, el.scrollTop];
      }
    });
    ctx.assert(
      data.same && data.hidden === "true" && data.count === 1 && data.emphasis,
      "单一精确标记且读屏忽略镜像 " + key,
    );
    ctx.equal(data.range, [start, end, rawValue], "按实际文本节点逐字核对范围 " + key);
    ctx.equal(data.editor, data.mirror, "输入与标记的字体、换行和缩进一致");
    ctx.equal(
      data.frame,
      data.other,
      "编辑区可用宽高及横纵滚动一致 " + key + " 输入 " + data.frame + " 标记 " + data.other,
    );
    ctx.equal(data.origin, data.layerOrigin, "输入与标记左上角重合 " + key);
    const first = data.rects[0], last = data.rects.at(-1);
    for (const [x, y, index] of [[first[0] + 1, first[2], start], [last[1] - 1, last[2], end]]) {
      await page.mouse.click(x, y);
      ctx.equal(await page.$eval(sel(key), (el) => [el.selectionStart, el.selectionEnd]), [
        index,
        index,
      ], "点击标记边界命中原生光标 " + key + " " + index);
    }
  };
  await verify("A", 12, 16, "1042");
  ctx.equal(
    await ctx.clipboard(() => click("copyIds")),
    "1042\n1051",
    "输出栏复制编号不是拼接文本",
  );
  await click("Difference");
  await expect("joined", "1042, 1051, 1053");
  await verify("A", 12, 16, "1042");
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await verify("A", 12, 16, "1042");
  await page.setViewport({ width: 1279, height: 801, deviceScaleFactor: 1 });
  await verify("A", 12, 16, "1042");
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await verify("A", 12, 16, "1042");
  await shot("03", "standalone-dark", "独立打开后切换深色", "双方差异三项且重复字突出");
  await page.emulateMediaFeatures([]);
  await click("clearB");
  await press("dialog.studio-guard .btn-danger");
  await page.waitForFunction((s) => document.querySelector(s).value === "", {}, sel("B"));
  await click("ListA");
  await page.select(sel("scope"), "ListA");
  await page.select(sel("split"), "Custom");
  await page.setViewport({ width: 1440, height: 704, deviceScaleFactor: 2 });
  await fill(sel("A"), raw);
  await expect("joined", "001042, O'Neil");
  await verify("A", 15, 21, "001042");
  await click("String");
  await expect("sql", sql);
  await click("filter");
  await fill(sel("term"), "Neil");
  await ready(sel("apply") + ":enabled");
  ctx.equal(await page.$$eval(".s03-preview code", (els) => els.map((e) => e.textContent)), [
    "O'Neil",
    "IN ('O''Neil')",
  ], "预览名单与 SQL 精确一致");
  ctx.assert(
    await page.$eval(".s03-preview", (e) => e.firstChild.offsetTop === e.lastChild.offsetTop),
    "宽窗预览同行",
  );
  ctx.equal(await text("ids"), "001042, O'Neil", "未应用时实际编号不变");
  await shot("03a", "standalone", "预览 Neil", "两种复制在顶部，处理步骤与保持两项的 SQL");
  ctx.equal(await ctx.clipboard(() => click("copyList")), "001042\nO'Neil", "预览中复制原编号");
  ctx.equal(await ctx.clipboard(() => click("copySql")), sql, "预览中复制原 SQL");
  await click("cancel");
  await page.select(sel("scope"), "Both");
  await page.select(sel("split"), "Mixed");
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  const wide = "中日한字";
  const prefix = wide + ",\n" +
    Array.from({ length: 36 }, (_, i) => i + "あ漢한".repeat(20)).join("\n") +
    ",\n\t";
  await fill(sel("B"), prefix + wide);
  await ready(".s03-pane:nth-child(2) mark");
  await verify("B", prefix.length, prefix.length + wide.length, wide);
  ctx.assert(
    await page.$eval(sel("B"), (e) => e.scrollTop > 0 && e.scrollWidth <= e.clientWidth),
    "长文换行滚至末尾",
  );
  await shot("03", "wide-text", "窄窗内折行并滚到 B 末尾", "制表符后的中日韩重复值对齐");
  await click("more");
  await click("wrap");
  const line = wide + ", " + "漢字한".repeat(65) + ", ";
  await fill(sel("B"), line + wide);
  await ready(".s03-pane:nth-child(2) mark");
  await verify("B", line.length, line.length + wide.length, wide);
  ctx.assert(
    await page.$eval(
      sel("B"),
      (e) => e.scrollLeft > 0 && document.documentElement.scrollWidth <= innerWidth,
    ),
    "仅输入框横滚",
  );
  await click("wrap");
  await click("more");
  await click("full");
  const query = "select * from orders where id in (1042,1048,1051)";
  await fill(sel("query"), query);
  const session = await page.createCDPSession();
  try {
    await page.$eval(sel("query"), (e) => e.setSelectionRange(7, 8));
    await session.send("Input.imeSetComposition", {
      text: "ming",
      selectionStart: 4,
      selectionEnd: 4,
    });
    ctx.equal(await value("query"), query.replace("*", "ming"), "浏览器实际组字未丢失");
    ctx.assert(await page.$eval(sel("send"), (e) => e.disabled), "查询组字期间禁止发出");
    await page.keyboard.sendCharacter("名称");
    ctx.equal(await value("query"), query.replace("*", "名称"), "组字只提交最终文本");
    await click("undo");
    ctx.equal(await value("query"), query, "撤销组字恢复手输入的完整查询");
  } finally {
    await session.detach();
  }
  await click("send");
  await press('dialog [data-destination="new"]');
  await page.waitForFunction((s) => document.querySelector(".s02-source")?.value === s, {}, query);
  ctx.equal(await page.$eval(".s02-source", (e) => e.value), query, "手动完整查询逐字送达 02");
}
