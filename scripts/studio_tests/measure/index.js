// SPDX-License-Identifier: GPL-3.0-or-later
const count = 10;
function summary(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  return { samples: values, p50: at(.5), p95: at(.95), max: at(1) };
}
async function replace(page, selector, text) {
  await page.$eval(selector, (e) => {
    e.focus();
    e.select();
  });
  await page.keyboard.sendCharacter(text);
}

// 以真实输入或点击进入捕获阶段为起点，下一帧读取用户可见的状态，排除驱动传输时间。
async function sample(page, selector, action, marker) {
  const probe = await page.evaluateHandle(
    (selector, marker) => {
      const control = document.querySelector(selector);
      const done = new Promise((resolve) => {
        const timeout = setTimeout(() => resolve(null), 6000);
        control.addEventListener(marker ? "beforeinput" : "click", (event) => {
          if (!event.isTrusted) return;
          const start = performance.now();
          function frame() {
            const ms = performance.now() - start;
            if (ms > 6000) return;
            if (marker) {
              const doc = document.querySelector(".s01-doc");
              const status = document.querySelector("#tool-status");
              const pending = doc.hasAttribute("aria-busy") && status.checkVisibility() &&
                status.textContent === globalThis.BrowserToolboxI18n.message("studio01Pending") &&
                !!status.textContent;
              if (pending || (doc.checkVisibility() && doc.textContent.includes(marker))) {
                clearTimeout(timeout);
                resolve({ ms, pending });
                return;
              }
            } else {
              const field = document.querySelector(".s04-sample");
              if (
                document.querySelector('.s04-source[data-phase="stopped"]') &&
                field.checkVisibility() && !field.disabled && !field.readOnly &&
                !field.closest("[inert]")
              ) {
                clearTimeout(timeout);
                resolve({ ms });
                return;
              }
            }
            requestAnimationFrame(frame);
          }
          requestAnimationFrame(frame);
        }, { once: true, capture: true });
      });
      return { done };
    },
    selector,
    marker,
  );
  try {
    await action();
    const result = await probe.evaluate((p) => p.done);
    if (!result) throw new Error("未观察到可信事件后的反馈 " + selector);
    return result;
  } finally {
    await probe.dispose();
  }
}

async function stops(ctx) {
  const { page } = ctx;
  await ctx.open("04");
  await replace(page, ".s04-pattern", "(?=a)^(a+)+$");
  const times = [];
  for (let i = 0; i < count; i++) {
    const text = "a".repeat(48 + i) + "!";
    await replace(page, ".s04-sample", text);
    await page.waitForSelector('.s04-source[data-phase="running"]', { timeout: 6000 });
    const result = await sample(page, ".s04-stop", () => page.click(".s04-stop"), "");
    times.push(result.ms);
    ctx.equal(await page.$eval(".s04-sample", (e) => e.value), text, "停止后完整保留样本 " + i);
    await replace(page, ".s04-sample", "ok" + i);
    ctx.equal(await page.$eval(".s04-sample", (e) => e.value), "ok" + i, "停止后真实输入 " + i);
  }
  return summary(times);
}

async function previews(ctx) {
  const { page } = ctx;
  const times = [], ready = [];
  let hints = 0;
  for (let i = 0; i < count; i++) {
    const marker = "ORDER-" + i;
    const body = "# " + marker + "\n\n";
    const text = body +
      ("Local order item 120.00  ".repeat(4) + "\n").repeat(1024).slice(0, 102400 - body.length);
    ctx.equal(new TextEncoder().encode(text).length, 102400, "100 KiB 样本 " + i);
    const start = performance.now();
    const result = await sample(
      page,
      ".s01-source",
      () => replace(page, ".s01-source", text),
      marker,
    );
    times.push(result.ms);
    if (result.pending) hints++;
    await page.waitForFunction(
      (marker) => document.querySelector(".s01-doc:not([aria-busy]) h1")?.textContent === marker,
      { timeout: 6000 },
      marker,
    );
    ready.push(performance.now() - start);
    ctx.assert(
      await page.$eval(".s01-source", (e, text) => e.value === text, text),
      "输入逐字保留 " + i,
    );
  }
  return { feedback: summary(times), previewWithDriver: summary(ready), hints };
}

export async function run(ctx) {
  const { page } = ctx;
  const env = await page.evaluate(() => ({
    cpu: navigator.hardwareConcurrency,
    deviceGiB: navigator.deviceMemory,
    platform: navigator.platform,
    dpr: devicePixelRatio,
    viewport: [innerWidth, innerHeight],
  }));
  ctx.assert(
    env.cpu > 0,
    "环境 " +
      JSON.stringify({ ...env, arch: Deno.build.arch, browser: await ctx.browser.version() }),
  );
  // 扩展页的 Resource Timing 可能为空。按导航的 loaderId 归集实际完成的本扩展子资源。
  const client = await page.createCDPSession();
  const pending = new Map(), loaded = [];
  const root = ctx.url("");
  client.on("Network.responseReceived", ({ requestId, loaderId, response, type }) => {
    if (type !== "Document" && response.url.startsWith(root) && response.status === 200) {
      pending.set(requestId, { loaderId, type, decodedBytes: 0 });
    }
  });
  client.on("Network.dataReceived", ({ requestId, dataLength }) => {
    const item = pending.get(requestId);
    if (item) item.decodedBytes += dataLength;
  });
  client.on("Network.loadingFinished", ({ requestId }) => {
    const item = pending.get(requestId);
    if (item) loaded.push(item);
    pending.delete(requestId);
  });
  const starts = [];
  let resources;
  try {
    await client.send("Network.enable");
    for (let i = 0; i <= count; i++) {
      const start = performance.now();
      await ctx.measure(i ? "01 热启动 " + i : "01 首次启动", () => ctx.open("01"));
      starts.push(performance.now() - start);
    }
    const pageEntries = await page.evaluate(() => performance.getEntriesByType("resource").length);
    const { frameTree } = await client.send("Page.getFrameTree");
    const entries = loaded.filter((r) => r.loaderId === frameTree.frame.loaderId);
    resources = {
      pageEntries,
      count: entries.length,
      decodedBytes: entries.reduce((n, r) => n + r.decodedBytes, 0),
      scripts: entries.filter((r) => r.type === "Script").length,
    };
    console.log("末次导航资源", resources);
  } finally {
    await client.detach();
  }
  ctx.assert(
    resources.scripts > 0,
    "01 首次与热启动毫秒 " +
      JSON.stringify({ first: starts[0], warm: summary(starts.slice(1)), resources }),
  );
  const heap = [], nodes = [];
  let active = true;
  const poll = async () => {
    while (active) {
      const m = await page.metrics();
      heap.push(m.JSHeapUsedSize);
      nodes.push(m.Nodes);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const sampling = poll();
  let preview;
  try {
    preview = await ctx.measure("01 连续输入", () => previews(ctx));
  } finally {
    active = false;
    await sampling;
  }
  ctx.assert(
    heap.length > 1 && heap.every(Number.isFinite) && nodes.every(Number.isFinite),
    "01 页面采样 " +
      JSON.stringify({
        samples: heap.length,
        heapBytes: Math.max(...heap),
        nodes: Math.max(...nodes),
      }),
  );
  // 独立测试稿不保留，允许真实离开提示。
  const accept = (dialog) => dialog.accept();
  page.once("dialog", accept);
  let stop;
  try {
    stop = await ctx.measure("04 连续停止", () => stops(ctx));
  } finally {
    page.off("dialog", accept);
  }
  ctx.assert(
    preview.feedback.max <= 300 && stop.max <= 200,
    "100 KiB 反馈逐次 ≤300 ms，停止逐次 ≤200 ms " + JSON.stringify({ preview, stop }),
  );
}
