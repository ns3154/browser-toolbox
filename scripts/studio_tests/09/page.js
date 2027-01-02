// SPDX-License-Identifier: GPL-3.0-or-later
// 只通过统一队列运行。协议读取封闭根的可见状态和坐标，点击交给浏览器。
async function until(read, label) {
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error("未等到" + label);
}

async function inspect(client, selector, scroll = false) {
  const { root } = await client.send("DOM.getDocument", { depth: 3, pierce: true });
  const html = root.children.find((n) => n.nodeName === "HTML");
  for (const host of html.children ?? []) {
    const shadow = host.shadowRoots?.[0];
    if (shadow?.shadowRootType !== "closed") continue;
    const { object } = await client.send("DOM.resolveNode", { nodeId: shadow.nodeId });
    const { objectId } = object;
    try {
      const { result, exceptionDetails } = await client.send("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        awaitPromise: true,
        arguments: [{ value: selector }, { value: scroll }],
        functionDeclaration: String(async function (selector, scroll) {
          const el = this.querySelector(selector);
          if (!el) return null;
          if (scroll) {
            el.scrollIntoView({ block: "nearest" });
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
          }
          const rect = el.getBoundingClientRect();
          if (!rect.width || !rect.height) return null;
          const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
          return {
            x,
            y,
            disabled: el.disabled,
            text: el.textContent,
            error: el.hasAttribute("data-error"),
            hittable: el.contains(this.elementFromPoint(x, y)),
          };
        }),
      });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      if (result.value) return result.value;
    } finally {
      await client.send("Runtime.releaseObject", { objectId });
    }
  }
  return null;
}

// 复用 X 的可见坐标读取方式。原始表格动作独立打开，保留 09 的两侧草稿。
export async function webTable(ctx) {
  const source = await ctx.newPage(), settings = await ctx.newPage();
  const title = "订单对账表";
  await source.goto(
    await ctx.fixture(`<!doctype html><meta charset="UTF-8"><title>对账来源-w09</title>
 <link rel="icon" href="data:,"><table><caption>订单对账表</caption>
 <tr><th>门店号</th><th>订单号</th><th>金额</th><th>状态</th></tr>
 <tr><td>S01</td><td>1048</td><td>90.00</td><td>PAID</td></tr>
 <tr><td>S02</td><td>1051</td><td>50.00</td><td>PAID</td></tr>
 <tr hidden><td>隐藏行</td></tr>
 <tr><td>S02</td><td style="visibility:hidden">隐藏编号</td><td>65.00</td><td>PAID</td></tr></table>`),
  );
  const client = await source.target().createCDPSession();
  ctx.cleanup(() => client.detach());
  const click = async (selector) => {
    const p = await until(async () => {
      const item = await inspect(client, selector, true);
      return item?.hittable && !item.disabled && item;
    }, selector);
    await source.mouse.click(p.x, p.y);
  };
  async function authorize(target) {
    const option = await target.waitForFunction(() =>
      [...document.querySelectorAll("dialog[open] button")].find((b) =>
        b.innerText.includes("对账来源-w09")
      )
    );
    await option.asElement().click();
    await option.dispose();
    await click('section[role="dialog"] > button:last-child');
  }
  await settings.bringToFront();
  await settings.goto(ctx.url("pages/mouse_options.html?toolsTab=tools#toolsOverview"));
  await settings.waitForSelector('[data-settings-ready="true"]');
  const entry = '[data-catalog-id="page:tables"] .bt-catalog-open';
  await settings.waitForSelector(entry, { visible: true });
  await settings.click(entry);
  await authorize(settings);
  await until(() => inspect(client, "#bt-tables-preview"), "已提取表格");
  // 等待导出端口收到后台 ready 回执，避免切页触发 register 阶段的 SOURCE_CHANGED。
  await until(
    () => inspect(client, '#bt-tables-send[data-export-ready="true"]'),
    "网页提取面板已就绪",
  );
  const send = () => click("#bt-tables-send");
  const preview = async (p) => {
    await p.waitForSelector("#s09-preview[open]");
    const text = await p.$eval("#s09-preview", (el) => el.innerText);
    ctx.assert(
      text.includes(title) && text.includes("1048") && !text.includes("隐藏"),
      "真实来源标题、可见行及隐藏格保护",
    );
  };
  return {
    async pull() {
      const p = ctx.page;
      await p.bringToFront();
      await p.click("#s09-pull");
      await authorize(p);
      await send();
      await preview(p);
    },
    async separate() {
      await source.bringToFront();
      await send();
      const url = ctx.url("pages/tools/index.html?tool=table.compare&source=page");
      const target = await ctx.browser.waitForTarget((t) => t.type() === "page" && t.url() === url);
      const p = await target.page();
      await preview(p);
      ctx.equal(await p.$eval("#s09-A", (el) => el.value), "", "新标签领取后尚未写入");
      await p.click("#s09-continue");
      ctx.assert((await p.$eval("#s09-A", (el) => el.value)).includes("1048"), "明确确认默认 A");
      await p.click("#s09-undo");
      ctx.equal(await p.$eval("#s09-A", (el) => el.value), "", "新标签一次撤销");
      await p.reload();
      await p.waitForSelector('#tool-status[data-state="error"]');
      ctx.equal(await p.$("#s09-preview"), null, "刷新禁止重复领取");
      await p.close();
    },
    async restart() {
      const cdp = await ctx.page.target().createCDPSession();
      const script = ctx.url("background_scripts/main.js");
      const versions = new Map();
      cdp.on("ServiceWorker.workerVersionUpdated", ({ versions: updates }) => {
        for (const v of updates) {
          if (v.scriptURL === script) versions.set(v.versionId, v);
        }
      });
      const running = () => [...versions.values()].find((v) => v.runningStatus === "running");
      const target = () =>
        ctx.browser.targets().find((t) => t.type() === "service_worker" && t.url() === script);
      // 目标复用时 Puppeteer 的 worker() 可能仍指向旧会话，每次独立读取运行时身份。
      async function identity() {
        const current = await until(target, "本扩展后台目标");
        const probe = await current.createCDPSession();
        try {
          let context;
          probe.on("Runtime.executionContextCreated", (event) => {
            context = event.context.uniqueId;
          });
          await probe.send("Runtime.enable");
          const { id } = await probe.send("Runtime.getIsolateId");
          ctx.assert(!!id && !!context, "取得后台隔离实例与执行上下文标识");
          return { id, context };
        } finally {
          await probe.detach();
        }
      }
      try {
        await cdp.send("ServiceWorker.enable");
        const old = await until(running, "找到本扩展的后台");
        const before = await identity();
        // 停止后台前先释放监控会话，避免 CFT 153 在残留调试会话下重启挂起。
        await ctx.detachWorkers?.();
        await cdp.send("ServiceWorker.stopWorker", { versionId: old.versionId });
        await until(() => versions.get(old.versionId).runningStatus === "stopped", "原后台退出");
        ctx.assert(!running(), "浏览器确认本扩展后台停止");
        await ctx.page.bringToFront();
        await ctx.page.click("#s09-pull");
        await ctx.page.waitForFunction(() =>
          document.querySelector("#s09-stop").hidden &&
          document.querySelector("#tool-status").dataset.state === "error"
        );
        // CFT 可复用目标 ID，必须核对原生状态和实际执行上下文。
        const fresh = await until(running, "新后台已启动");
        const after = await identity();
        ctx.assert(
          after.id !== before.id && after.context !== before.context,
          "后台隔离实例与执行上下文均已更换",
        );
        console.log("后台重启目标", old.targetId === fresh.targetId ? "复用" : "更换");
        ctx.assert(
          await ctx.page.evaluate(() =>
            document.querySelector("#tool-status").textContent.includes(
              globalThis.BrowserToolboxI18n.message("studioPageSourceEmpty"),
            )
          ),
          "后台确认没有可领取的旧提取记录",
        );
        ctx.equal(await ctx.page.$("#s09-preview"), null, "重启后旧提取面板不能领取");
      } finally {
        await cdp.detach();
        await ctx.attachWorkers?.();
      }
    },
  };
}
