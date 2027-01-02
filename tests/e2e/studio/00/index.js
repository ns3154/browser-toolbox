// SPDX-License-Identifier: GPL-3.0-or-later
import { openNativePopup } from "../../core/e2e_quick_tools.js";

// 仅由统一队列传入隔离浏览器，真实保存后再从原生弹窗启动工作台。
export async function run(ctx) {
  const { page, browser } = ctx;
  const entry = '[data-catalog-id="code.format"] .bt-catalog-config';
  const choice = (value) => page.click('dialog[open] input[value="' + value + '"]');
  const action = (value) => page.click('dialog[open] [data-catalog-action="' + value + '"]');
  const shot = (id, state, p, entry, action, expected) =>
    ctx.shot(id, state, {
      page: p,
      zoom: "100%",
      fixture: "全新配置与本地合成网页",
      entry,
      action,
      expected,
    });
  const inspect = () =>
    page.evaluate(() => {
      const tools = BrowserToolboxSettingsRepositoryInstance.getSettings().tools;
      const layout = BrowserToolboxPopupBlocks.resolvePopupLayout(tools);
      return {
        main: layout.main,
        drawer: layout.drawer.map((item) => item.id),
        pinned: tools.pinnedIds,
        popup: tools.popup,
        rules: BrowserToolboxSettingsRepositoryInstance.getSettings().siteRules,
      };
    });
  const saved = () =>
    page.waitForFunction(() =>
      document.querySelector("#save-settings").disabled &&
      document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved") &&
      !document.querySelector("#dirty-status").textContent
    );
  const source = await ctx.newPage();
  await source.goto(
    await ctx.fixture(
      "<!doctype html><link rel='icon' href='data:,'><title>目录来源</title><h1>测试页面</h1>",
    ),
  );
  await page.bringToFront();
  await page.goto(ctx.url("pages/mouse_options.html?toolsTab=tools#toolsOverview"));
  await page.waitForSelector('[data-settings-ready="true"]');
  const warnings = [];
  const [expectedWarning, selectionWarning] = await page.evaluate(() =>
    ["catalogSyncWarning", "catalogSelectionWarning"].map((key) => BrowserToolboxI18n.message(key))
  );
  page.on("dialog", async (dialog) => {
    warnings.push(dialog.message());
    if (dialog.message() === expectedWarning) await dialog.accept();
    else await dialog.dismiss();
  });
  const expected = [
    ["markdown.edit", "code.format", "text.batch", "regex.test", "cron.expression"],
    [
      "link.extract",
      "page.read",
      "page.outline",
      "page.markdown",
      "page:tables",
      "page:images",
      "page:highlight",
    ],
    ["json.format", "json.diff", "json.extract", "json.entity", "table.compare", "table.convert"],
    ["page.capture", "color.pick", "image.compress", "image.ocr", "qr.code"],
    ["url.parse", "curl.convert", "log.view", "sql.restore", "data.mask"],
    [
      "codec.transform",
      "config.convert",
      "text.diff",
      "time.convert",
      "id.generate",
      "password.generate",
    ],
  ];
  ctx.equal(
    await page.$$eval(
      ".bt-catalog-group",
      (groups) =>
        groups.map((g) =>
          [...g.querySelectorAll("[data-catalog-id]")].map((el) => el.dataset.catalogId)
        ),
    ),
    expected,
    "34 项目录逐组次序与原图相同",
  );
  ctx.equal(
    await page.evaluate(() => [
      BrowserToolboxToolRegistry.list().length,
      BrowserToolboxPopupBlocks.CATALOG.length,
      document.querySelectorAll("#context-menu-tool-list input").length,
    ]),
    [31, 40, 22],
    "实际启用 31 项，40 个积木和 22 个选区入口",
  );
  const all = expected.flat();
  const actions = ["page:tables", "page:images", "page:highlight"];
  const oldTools = [
    "json.format",
    "config.convert",
    "text.diff",
    "codec.transform",
    "time.convert",
    "id.generate",
    "password.generate",
    "table.convert",
    "page.markdown",
    "qr.code",
  ];
  const fresh = all.filter((id) => !actions.includes(id) && !oldTools.includes(id));
  ctx.equal(fresh.length, 21, "新增工具固定 21 项");
  const ids = () =>
    page.$$eval(
      ".bt-catalog-group [data-catalog-id]",
      (rows) => rows.map((row) => row.dataset.catalogId),
    );
  const search = "#browser-tool-directory-search";
  const query = async (target, selector, text) => {
    await target.click(selector, { clickCount: 3 });
    await target.keyboard.press("Backspace");
    if (text) await target.keyboard.sendCharacter(text);
  };
  // 点击筛选只能保证按钮入屏。等字体和滚动稳定后，逐行检查真实命中再取证。
  const revealCatalog = async (filter, items) => {
    const visible = await page.evaluate(async (key) => {
      await document.fonts.ready;
      const search = document.querySelector("#browser-tool-directory-search");
      const card = search.closest(".browser-toolbox-settings-subcard");
      card.scrollIntoView({ block: "center", behavior: "instant" });
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const inView = (node) => {
        if (!node || !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
          return false;
        }
        const { left, top, right, bottom, width, height } = node.getBoundingClientRect();
        return width > 0 && height > 0 && left >= 0 && top >= 0 &&
          right <= innerWidth && bottom <= innerHeight &&
          node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
      };
      const active = card.querySelector('[data-filter="' + key + '"][aria-pressed="true"]');
      return {
        header: inView(search) && inView(active),
        rows: [...card.querySelectorAll(".bt-catalog-group [data-catalog-id]")]
          .filter(inView).map((row) => row.dataset.catalogId),
      };
    }, filter);
    ctx.assert(visible.header, "目录搜索框及当前筛选可见 " + filter);
    ctx.equal(visible.rows, items, "目录结果全部入屏且未被遮挡 " + filter);
  };
  const checkFilter = async (filter, items) => {
    const selector = '[data-filter="' + filter + '"]';
    await page.click(selector);
    ctx.equal(await ids(), items, "逐项核对筛选顺序 " + filter);
    ctx.assert(
      await page.$eval(
        selector,
        (el, key, count) =>
          el.getAttribute("aria-pressed") === "true" &&
          el.textContent === BrowserToolboxI18n.message(key) + " " + count &&
          document.querySelector("#browser-tool-directory-status").textContent.includes(
            " · " + count,
          ),
        filter,
        items.length,
      ),
      "筛选数和实际结果一致 " + filter,
    );
    await revealCatalog(filter, items);
    await shot("00", filter, page, "工具目录", "筛选", "显示 " + items.length + " 项");
  };
  await checkFilter("catalogNew", fresh);
  await checkFilter("catalogActions", actions);
  await checkFilter("catalogAll", all);
  await query(page, search, "zz-no-match-872");
  ctx.equal(await ids(), [], "无匹配时不留旧条目");
  ctx.assert(
    await page.$eval(
      "#browser-tool-directory-status",
      (el) => el.textContent === BrowserToolboxI18n.message("toolCatalogNoResults"),
    ),
    "空态提示",
  );
  await query(page, search, "sql");
  ctx.equal(await ids(), ["sql.restore", "code.format", "text.batch"], "目录只显示直接用途");
  await page.click(".bt-catalog-related summary");
  ctx.equal(
    await page.$$eval(
      ".bt-catalog-related[open] [data-catalog-id]",
      (rows) => rows.map((row) => row.dataset.catalogId),
    ),
    ["table.convert"],
    "展开附带用途",
  );
  await query(page, search, "");
  ctx.equal(await ids(), all, "清空搜索恢复六组");
  for (const id of ["curl.convert", "log.view", "sql.restore", "data.mask"]) {
    const field = '#context-menu-tool-list input[data-tool-id="' + id + '"]';
    await page.click(field);
    ctx.assert(
      await page.$eval(field, (el) =>
        !el.checked &&
        document.activeElement ===
          el.closest(".bt-sensitive-option").querySelector(".bt-manual-input") &&
        document.activeElement.href.endsWith("?tool=" + el.dataset.toolId + "&source=settings") &&
        document.querySelector("#save-settings").disabled),
      "取消后未勾选，聚焦手工空白入口 " + id,
    );
  }
  ctx.equal(warnings.splice(0), Array(4).fill(selectionWarning), "四个敏感入口均可拒绝暂存");
  const native = new WeakMap();
  const popup = async (id, state, expectedDrawer) => {
    const existing = new Set(browser.targets());
    // 原生窗口装配后还会替换节点。沿用双帧稳定、真实坐标命中与关闭检查。
    const popup = await openNativePopup(browser, page, source);
    const target = await browser.waitForTarget((t) =>
      !existing.has(t) && t.url() === ctx.url("pages/action.html")
    );
    const panel = await target.asPage();
    native.set(panel, popup);
    await popup.click("#bt-popup-drawer-toggle");
    await panel.waitForSelector("#bt-popup-drawer:not([hidden])");
    ctx.equal(
      await panel.$$eval(
        "#bt-popup-drawer .bt-popup-cell",
        (cells) => cells.map((cell) => cell.dataset.blockId),
      ),
      expectedDrawer,
      "核对原生抽屉顺序 " + state,
    );
    if (id !== "00") {
      const rows = [[6], [2, 2, 2], [2, 2, 2], [3, 3], [6]];
      if (state === "sixth") rows.push([6]);
      ctx.equal(
        await panel.$$eval(
          '[data-zone="main"] .bt-popup-row',
          (rows) =>
            rows.map((row) =>
              [...row.querySelectorAll(".bt-popup-cell")].map((cell) => Number(cell.dataset.cols))
            ),
        ),
        rows,
        "逐行核对主屏 " + state,
      );
    }
    await shot(id, state, panel, "原生弹窗", "展开抽屉", "抽屉项数 " + expectedDrawer.length);
    if (["before", "cancelled", "restored"].includes(state)) await popup.close();
    return panel;
  };
  const launchCode = async (panel, selector) => {
    const old = new Set(browser.targets());
    const launched = browser.waitForTarget((t) =>
      !old.has(t) && t.url().startsWith(ctx.url("pages/tools/index.html")) &&
      new URL(t.url()).searchParams.get("tool") === "code.format"
    );
    const popup = native.get(panel);
    if (popup) await popup.click(selector, { closes: true });
    else {
      // 命令中心使用普通标签页，打开工具时可能同步关闭自身。
      await panel.click(selector).catch((error) => {
        if (!panel.isClosed()) throw error;
      });
    }
    const tool = await (await launched).page();
    await tool.waitForSelector("textarea.s02-source", { visible: true });
    return tool;
  };
  const initial = await inspect();
  await page.click(entry);
  await choice("pair");
  ctx.assert(
    await page.$eval(
      'dialog[open] input[value="pair"]',
      (el) => el.closest("label").textContent.includes(BrowserToolboxI18n.message("catalogResize")),
    ),
    "提前告知密码生成尺寸变化",
  );
  await shot("00", "pair", page, "开发者布局", "暂选并排", "提示密码生成宽度变化");
  await action("draft");
  await shot("00", "draft", page, "布局编辑器", "暂存并排", "尚未保存，可撤销");
  await page.click('[data-builder-action="undo"]');
  ctx.assert(await page.$eval("#save-settings", (el) => el.disabled), "并排宽度与顺序可一步撤销");
  await page.click("#tools-tab-tools");
  await page.click(entry);
  await choice("pair");
  await action("save");
  await saved();
  const developer = await inspect();
  ctx.equal(developer.main, initial.main, "开发者主屏原样保留");
  ctx.equal(developer.drawer, [
    ...initial.drawer.slice(0, 5),
    "tool:code.format",
    ...initial.drawer.slice(5),
  ], "在密码与提取表格之间插入");
  await page.click("#tools-tab-tools");
  await revealCatalog("catalogAll", all);
  await shot("00", "directory", page, "设置目录", "保存并排布局", "代码美化显示在抽屉");
  const devPanel = await popup("00", "developer", developer.drawer);
  ctx.equal(
    await devPanel.$$eval(
      '#bt-popup-drawer [data-tool-id="code.format"], #bt-popup-drawer [data-tool-id="password.generate"]',
      (buttons) =>
        buttons.map((
          b,
        ) => [b.closest(".bt-popup-cell").dataset.cols, b.getBoundingClientRect().top]),
    ),
    await devPanel.$eval(
      '#bt-popup-drawer [data-tool-id="code.format"]',
      (b) => Array(2).fill(["3", b.getBoundingClientRect().top]),
    ),
    "密码生成与代码美化各占半行",
  );
  await native.get(devPanel).close();
  await page.bringToFront();
  const center = await ctx.newPage();
  await center.goto(ctx.url("pages/command_center.html"));
  await center.waitForSelector("#command-center-results li");
  await center.type("#command-center-search", "sql");
  const sqlIds = () =>
    center.$$eval('[data-entry-id^="tool:"]', (items) => items.map((el) => el.dataset.entryId));
  ctx.equal(
    await sqlIds(),
    ["tool:sql.restore", "tool:code.format", "tool:text.batch"],
    "SQL 三项直接用途",
  );
  await shot("00", "sql", center, "命令中心", "输入 sql", "仅三项直接用途");
  await center.focus("#command-center-related");
  await center.keyboard.press("Enter");
  ctx.assert((await sqlIds()).includes("tool:table.convert"), "相关工具可展开");
  await shot("00", "related", center, "命令中心", "展开附带用途", "表格转换独立列出");
  for (
    const [q, first] of [
      ["MySQL", "table.convert"],
      ["md", "page.markdown"],
      ["ocr", "image.ocr"],
      ["去重 sql", "text.batch"],
      ["MyBatis 参数", "sql.restore"],
    ]
  ) {
    await query(center, "#command-center-search", q);
    ctx.equal((await sqlIds())[0], "tool:" + first, "别名与跨字段 " + q);
  }
  await page.bringToFront();
  await page.click(".browser-toolbox-tool-toggle:has(#tools-enabled) i");
  await page.click("#save-settings");
  await saved();
  await center.bringToFront();
  await center.reload();
  await center.waitForSelector("#command-center-results li");
  await query(center, "#command-center-search", "sql");
  ctx.equal(await sqlIds(), [], "关闭工具后不会通过精确词补回禁用项");
  ctx.assert(
    await center.$eval("#command-center-related", (el) => el.hidden),
    "禁用时不显示附带用途",
  );
  await page.bringToFront();
  await page.click(".browser-toolbox-tool-toggle:has(#tools-enabled) i");
  await page.click("#save-settings");
  await saved();
  await center.bringToFront();
  await center.reload();
  await center.waitForSelector('[data-entry-id="tool:code.format"]');
  await query(center, "#command-center-search", "sql");
  ctx.equal(
    await sqlIds(),
    ["tool:sql.restore", "tool:code.format", "tool:text.batch"],
    "重新开启后恢复直接用途",
  );
  const independent = await launchCode(center, '[data-entry-id="tool:code.format"]');
  ctx.equal(
    await independent.$eval("textarea.s02-source", (el) => el.value),
    "",
    "无网页目标打开空白本地工作台",
  );
  await independent.close();
  if (!center.isClosed()) await center.close();
  await page.bringToFront();
  await page.click("#tools-tab-layout");
  if (!await page.$('[data-preset="geekCompact"]')) {
    await page.click(".bt-builder-narrow-preset-name + button");
  }
  await page.click('[data-preset="geekCompact"]');
  await page.click("#save-settings");
  await saved();
  const before = await inspect();
  const four = ["block:modules", "page:tables", "page:images", "page:highlight"];
  ctx.equal(before.drawer, four, "极客原抽屉四项");
  await popup("00a", "before", four);
  await page.bringToFront();
  await page.click("#tools-tab-tools");
  await page.click(entry);
  await shot("00a", "add", page, "设置目录", "加入弹窗", "预告第六行与追加位置");
  await choice("main");
  ctx.assert(
    await page.$eval(
      ".bt-catalog-dialog",
      (el) =>
        !el.querySelector(".bt-catalog-unsaved").hidden &&
        el.querySelector("p").textContent === BrowserToolboxI18n.message("catalogRows")
            .replace("{rows}", "5").replace("{next}", "6"),
    ),
    "确认框标明未保存与第六行",
  );
  await shot("00a", "preview-main", page, "加入弹窗", "主屏暂选", "已有五行，新增为第六行");
  await action("cancel");
  ctx.equal(await inspect(), before, "取消主屏添加没有写入");
  await shot("00a", "cancel", page, "目录", "取消第六行", "布局保持原样");
  await page.click(entry);
  await action("discard");
  ctx.equal(await inspect(), before, "放弃本次添加不保存");
  await page.click(entry);
  await choice("main");
  await action("save");
  await saved();
  const sixth = await inspect();
  ctx.equal(sixth.main.map((item) => item.id), [
    ...before.main.map((item) => item.id),
    "tool:code.format",
  ], "第十一项追加在主屏末端");
  const sixthPanel = await popup("00a", "sixth", four);
  const eleventh =
    '[data-zone="main"] .bt-popup-row:nth-child(6) button[data-tool-id="code.format"]';
  await sixthPanel.focus(eleventh);
  ctx.assert(
    await sixthPanel.$eval(eleventh, (b) => {
      b.scrollIntoView({ block: "center" });
      const r = b.getBoundingClientRect();
      return document.activeElement === b && !b.disabled && b.contains(document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2,
      ));
    }),
    "第十一项可聚焦且真实命中",
  );
  const sixthTool = await launchCode(sixthPanel, eleventh);
  ctx.equal(
    await sixthTool.$eval("main.studio", (el) => el.dataset.toolId),
    "code.format",
    "第六行实际打开代码美化",
  );
  await sixthTool.close();
  await page.bringToFront();
  await page.click("#tools-tab-tools");
  await page.click(entry);
  await choice("remove");
  await action("save");
  await saved();
  ctx.equal(await inspect(), before, "移走第六行后还原短名和顺序");
  await page.click("#tools-tab-tools");
  await page.click(entry);
  await shot("00a", "drawer", page, "极客布局", "选择默认位置", "保存前预览抽屉第五项");
  await action("save");
  await saved();
  const after = await inspect();
  const five = [...four, "tool:code.format"];
  ctx.equal(after.drawer, five, "第五项来自真实保存");
  for (const key of ["main", "pinned", "rules"]) ctx.equal(after[key], before[key], "保持 " + key);
  const panel = await popup("00a", "added", five);
  await shot("00c", "launch", panel, "极客抽屉", "查看第五项", "可启动代码美化");
  const tool = await launchCode(panel, '#bt-popup-drawer button[data-tool-id="code.format"]');
  await tool.click('#s02-language [data-value="java"]');
  await tool.$eval("textarea.s02-source", (el) => {
    el.focus();
    el.select();
  });
  await tool.keyboard.sendCharacter("int sum(int a,int b){return a+b;}");
  await tool.click("#s02-format");
  await tool.waitForFunction(() =>
    document.querySelector(".s02-result").textContent.includes("return a + b;")
  );
  ctx.equal(
    await tool.$eval(".s02-result", (el) => el.textContent.trim()),
    "int sum(int a, int b) {\n    return a + b;\n}",
    "代码美化产生真实 Java 四空格输出",
  );
  await shot("00c", "java", tool, "抽屉第五项", "美化 Java", "参数、运算符空格与换行");
  await page.bringToFront();
  await page.click("#tools-tab-tools");
  await page.click(entry);
  await choice("remove");
  ctx.assert(
    await page.$eval(
      ".bt-catalog-impact",
      (el) => !el.hidden && el.textContent === BrowserToolboxI18n.message("catalogRemoveHint"),
    ),
    "仅移走本项，目录仍能打开",
  );
  await shot("00c", "remove", page, "设置目录", "准备移走", "提示仅移走入口");
  await action("cancel");
  ctx.equal(await inspect(), after, "取消移走仍有五项");
  await popup("00c", "cancelled", five);
  await page.bringToFront();
  await page.click(entry);
  await choice("remove");
  await action("save");
  await saved();
  await page.reload();
  await page.waitForSelector('[data-settings-ready="true"]');
  ctx.equal(await inspect(), before, "确认后重载恢复原四项并消除多余差量");
  await popup("00c", "restored", four);
  await page.bringToFront();
  await page.click("#tools-tab-tools");
  ctx.assert(
    await page.$eval(
      '[data-catalog-id="code.format"] a',
      (el) => el.href.endsWith("?tool=code.format&source=settings"),
    ),
    "移走后目录仍可打开",
  );
  const original = await page.$eval("#language", (el) => el.value);
  for (const locale of ["zh_CN", "zh_TW", "en", "ja", "es", original]) {
    if (await page.$eval("#language", (el) => el.value) === locale) continue;
    await page.click('[data-section="general"]');
    await page.select("#language", locale);
    await page.click("#save-settings");
    await saved();
    await page.click('[data-section="toolsOverview"]');
    await page.click("#tools-tab-tools");
    await query(page, search, "去重 sql");
    ctx.equal(await ids(), ["text.batch"], "切语后仍能检索中文用途 " + locale);
    ctx.assert(
      await page.$eval(
        '[data-filter="catalogNew"]',
        (el) => el.textContent === BrowserToolboxI18n.message("catalogNew") + " 21",
      ),
      "筛选器跟随切语 " + locale,
    );
    await query(page, search, "");
    ctx.equal(await ids(), all, "切语后恢复全部 " + locale);
  }
  ctx.equal(await inspect(), before, "切语不改变已恢复布局");
  ctx.assert(
    warnings.length > 0 && warnings.every((text) => text === expectedWarning),
    "同步新入口时提示旧端风险",
  );
}
