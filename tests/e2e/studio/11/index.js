// SPDX-License-Identifier: GPL-3.0-or-later
// 仅由 Q 的真实隔离队列运行。测试命令作为文本输入，绝不执行生成代码。
export async function run(ctx) {
  const { page } = ctx;
  const ready = (s) => page.waitForSelector(s, { visible: true });
  const click = async (s) => {
    await ready(s);
    await page.click(s);
  };
  const fill = async (s, v) => {
    await ready(s);
    await page.focus(s);
    await page.$eval(s, (e) => e.select());
    await page.keyboard.sendCharacter(v);
  };
  const text = (s) => page.$eval(s, (e) => e.textContent);
  const val = (s) => page.$eval(s, (e) => e.value);
  const input = "#s11-source", limit = '[data-field="params:0"]', output = "#s11-output";
  const lang = (id) => click('#s11-language [data-value="' + id + '"]');
  const shot = async (id, state, action, expected) => {
    await page.evaluate(() =>
      new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
    );
    await ctx.shot(id, state, {
      fixture: "合成订单与不可用测试凭据",
      entry: "11 cURL 转代码",
      action,
      expected,
    });
  };
  const requests = [];
  const watch = (r) => {
    if (/^https?:/.test(r.url())) requests.push(r.resourceType());
  };
  page.on("request", watch);
  ctx.cleanup(() => {
    page.off("request", watch);
  });
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await ctx.open("11");
  ctx.equal(
    await page.evaluate(() =>
      ["curl.convert", "code.format"].map((id) =>
        globalThis.BrowserToolboxToolRegistry.isActive(id)
      )
    ),
    [true, true],
    "真实注册表两端都已激活",
  );
  const clean = async () => {
    const safe = await page.evaluate(() =>
      ![
        document.body.outerHTML,
        ...Array.from(document.querySelectorAll("input,textarea,button"), (el) => el.value),
      ].some((s) => s.includes("Z9m5Q6"))
    );
    ctx.assert(safe, "正文、控件值及可访问属性不含凭据");
  };
  const copy = async () => {
    await ready("#s11-copy:enabled");
    const expected = await text(output);
    ctx.assert(expected.length > 0 && !expected.includes("Z9m5Q6"), "复核后生成");
    for (const s of ["#s11-copy", "#s11-copy-pane"]) {
      ctx.equal(await ctx.clipboard(() => page.click(s)), expected, "两处复制均等于显示的完整代码");
    }
    return expected;
  };
  const get = [
    "curl 'https://api.example.test/orders?limit=2'",
    "  -H 'Accept: application/json'",
    "  -H 'Authorization: Bearer Z9m5Q6'",
    "  --compressed",
  ].join(" \\\n");
  await fill(input, get);
  await ready("#s11-copy:enabled");
  await clean();
  const first = await copy();
  ctx.assert(
    first.includes("limit=2") && first.includes("application/json") &&
      first.includes("Bearer <REDACTED>"),
    "GET 保留参数和头",
  );
  await shot("11", "get", "粘贴多行 GET", "遮盖凭据、保留 Accept、解释解压");
  await click("#s11-reveal");
  ctx.assert((await val(input)).includes("Z9m5Q6"), "临时原文仅供查看");
  await page.keyboard.press("Tab");
  await clean();
  ctx.equal(await text(output), first, "揭示不影响输出");
  const post = (n) =>
    [
      "curl 'https://user:Z9m5Q6@api.example.test/orders?limit=" + n +
      "&api_key=Z9m5Q6&tag=a&tag=b#Z9m5Q6'",
      "  -H 'Cookie: session_id=Z9m5Q6; access_token=Z9m5Q6; session_id=Z9m5Q6' -H 'Content-Type: application/json'",
      '  -d \'{"status":"PAID","token":"Z9m5Q6","items":[{"password":"Z9m5Q6"}]}\'',
    ].join(" \\\n");
  await page.setViewport({ width: 1440, height: 852, deviceScaleFactor: 1 });
  await fill(input, post(2));
  await ready(limit);
  await clean();
  await fill(limit, "20");
  ctx.assert(
    await page.evaluate(() =>
      ["copy", "copy-pane", "send"].every((id) => document.getElementById("s11-" + id).disabled)
    ),
    "修订后旧产物全部禁用",
  );
  await shot("11a", "edit", "把 limit 从 2 改成 20", "原值和待重新生成提示");
  await click("#s11-generate");
  const deliver = async (target) => {
    await click("#s11-send:enabled");
    await click('dialog[open] [data-destination="' + target + '"]');
  };
  const controls = "dialog[open] .studio-dialog-buttons ";
  const choose = async (mode) => {
    await click('dialog[open] [data-choice="' + mode + '"]');
    await click(controls + "button:last-child");
  };
  const back = async () => {
    await click(".studio-navigation .btn-ghost");
    await click(controls + ".btn-primary");
    await ready("#s11-send:enabled");
    await clean();
  };
  const receive = async (expected) => {
    await page.waitForFunction(
      (v) => document.querySelector(".s02-source")?.value === v,
      {},
      expected,
    );
    await click("#s02-format");
    await page.waitForFunction(() =>
      document.querySelector(".s02-result")?.textContent.includes("PAID") &&
      !document.querySelector("#s02-copy")?.disabled
    );
    ctx.equal(await val(".s02-source"), expected, "02 原稿与复制逐字一致");
    await clean();
  };
  let original = "";
  for (const language of ["javascript", "python", "java"]) {
    await lang(language);
    await clean();
    ctx.equal(await val(limit), "20", "切换保留修订");
    const expected = await copy();
    ctx.assert(
      expected.includes("20") && expected.includes("POST") && expected.includes("PAID") &&
        (expected.match(/limit/g) || []).length === 1,
      "查询仅拼一次",
    );
    ctx.assert(
      language === "python"
        ? expected.includes('("tag", "a")') && expected.includes('("tag", "b")')
        : expected.includes("tag=a&tag=b"),
      "重复查询顺序",
    );
    if (language === "java") {
      ctx.assert(
        expected.includes(
          'String.join("; ", "session_id=<REDACTED>", "access_token=<REDACTED>", "session_id=<REDACTED>")',
        ),
        "Java 逐项转义保序",
      );
    }
    if (language === "python") {
      ctx.assert(
        (expected.match(/"session_id"/g) || []).length === 2 &&
          (await text(".s11-notes")).includes("dict"),
        "重复 Cookie 已解释且未丢失",
      );
    }
    await shot("11a", language, "重新生成并切换目标语言", "保留 20、嵌套占位符和请求方法");
    if (language === "javascript") {
      original = expected;
      await deliver("new");
      await receive(expected);
    } else if (language === "python") {
      await deliver("local");
      await ready('[data-choice="replace"]');
      await page.keyboard.press("Escape");
      await ready("#s11-send:enabled");
      ctx.equal(await text(output), expected, "取消返回后来源未改");
      await deliver("local");
      await ready('[data-choice="replace"]');
      const saved = await ctx.download(() => page.click(controls + ".btn-soft"));
      ctx.equal(new TextDecoder().decode(saved.bytes), original, "先下载只得到原草稿");
      ctx.assert(
        saved.name.startsWith("source.") && saved.mime.startsWith("text/"),
        "旧稿下载文件名和类型",
      );
      ctx.equal(await val(".s02-source"), original, "下载后仍未覆盖");
      await choose("replace");
      await receive(expected);
      await click("#s02-indent-button");
      await click('#s02-indent-menu [data-value="2"]');
      await click("#s02-format");
      await page.waitForFunction(() =>
        document.querySelector(".s02-result").textContent.includes('\n  method="POST"')
      );
      await click("details.s02-more > summary");
      await ready("details.s02-more[open] #s02-undo:enabled");
      ctx.assert(
        await page.$eval("#s02-undo", (el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
        "更多已展开，撤销按钮可直接命中",
      );
      await click("#s02-undo");
      ctx.assert(
        await page.$eval("details.s02-more", (el) => !el.open),
        "单击撤销后更多菜单收起",
      );
      ctx.equal(await val(".s02-source"), original, "撤销一次恢复旧草稿");
    } else {
      await deliver("local");
      await choose("new");
      await receive(expected);
      ctx.assert((await val(".s02-source")).includes("HttpClient"), "另开 Java 新稿");
    }
    await back();
  }
  for (const action of ["cancel", "keep", "new"]) {
    await fill(input, post(5));
    await ready("#s11-keep");
    await clean();
    if (action === "cancel") {
      await shot("11a", "conflict", "将原命令 limit 改为 5", "逐项选择 5、20 或取消");
    }
    await click("#s11-" + action);
    ctx.equal(await val(limit), action === "new" ? "5" : "20", "冲突选择 " + action);
    if (action === "keep") {
      await click("#s11-undo");
      ctx.assert((await val(input)).includes("limit=2"), "撤销冲突选择恢复原命令");
    }
  }
  await lang("python");
  await fill(input, "curl -X POST 'https://api.example.test/export' -d 'status=PAID&format=csv'");
  const form = await copy();
  ctx.assert(form.includes('("status", "PAID")') && form.includes('("format", "csv")'), "表单保真");
  await shot("11a", "form", "粘贴独立表单", "显示有序 data");
  await deliver("new");
  await receive(form);
  await back();
  await fill(input, get + " --unknown=Z9m5Q6");
  await clean();
  await ready("#s11-confirm");
  await click("#s11-confirm");
  await ready("#s11-copy:enabled");
  await fill(input, "curl https://example.test -d @file");
  ctx.assert(await page.$eval("#s11-copy", (e) => e.disabled), "文件引用禁止生成");
  await fill(input, get);
  await page.setViewport({ width: 720, height: 830, deviceScaleFactor: 1 });
  ctx.assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "窄屏根节点不横滚",
  );
  await shot("11", "narrow", "切到 720 像素", "纵向工作区可滚动");
  ctx.equal(requests, [], "全流程没有 HTTP 请求");
}
