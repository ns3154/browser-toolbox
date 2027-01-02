// SPDX-License-Identifier: GPL-3.0-or-later
// 仅供统一队列主动执行，不能从普通单测顺带启动浏览器。
// deno-lint-ignore no-import-prefix no-unversioned-import
import puppeteer from "npm:puppeteer";
import { deepStrictEqual, ok } from "node:assert/strict";

// 通过开发者工具在扩展内真实的模块线程里取样。字体匹配信息只留在本次测试。
function probeFonts() {
  const ctx = new OffscreenCanvas(64, 64).getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("线程没有二维画布");
  function sample(text, font) {
    ctx.font = "36px " + font;
    const unique = new Set();
    let empty = 0;
    for (const char of text) {
      ctx.clearRect(0, 0, 64, 64);
      ctx.fillText(char, 7, 46);
      const data = ctx.getImageData(0, 0, 64, 64).data;
      if (!data.some(Boolean)) empty++;
      else unique.add(String.fromCharCode(...data));
    }
    return { count: text.length, distinct: unique.size, empty };
  }
  const han = "汉字印刷测试山雨風雲";
  const latin = sample("abRT0359", "sans-serif");
  const Chinese = ["sans-serif", "serif", "monospace", '"Noto Sans CJK SC", sans-serif']
    .map((font) => ({ font, ...sample(han, font) }));
  return { latin, Chinese, hasCjk: Chinese.some((item) => item.distinct === item.count) };
}

async function browserCheck() {
  const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH");
  const extension = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH");
  if (
    !extension || Deno.build.os !== "linux" || executablePath !== "/opt/chrome-linux64/chrome" ||
    Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL") ||
    Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false"
  ) {
    throw new Error("仅在队列的离线 Linux CFT 环境中使用独立无头配置和指定的扩展目录");
  }
  const fontsOnly = Deno.args.includes("--fonts-only");
  if (Deno.args.includes("--expect-no-cjk") && Deno.args.includes("--expect-cjk")) {
    throw new Error("不能同时断言有、无中文");
  }
  const script = fontsOnly
    ? "pages/tools/markdown/worker.js"
    : "pages/tools/studio/image_ocr/engine/worker.js";
  await Deno.stat(extension + "/" + script);
  const profile = await Deno.makeTempDir({ prefix: "browser-toolbox-ocr-" });
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      userDataDir: profile,
      pipe: true,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        "--disable-extensions-except=" + extension,
        "--load-extension=" + extension,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-sync",
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND",
      ],
    });
    const target = await browser.waitForTarget(
      (t) => t.type() === "service_worker" && t.url().endsWith("/background_scripts/main.js"),
      { timeout: 15000 },
    );
    const page = await browser.newPage();
    const external = [];
    page.on("request", (request) => {
      if (/^https?:/.test(request.url())) external.push(request.resourceType());
    });
    const base = "chrome-extension://" + new URL(target.url()).host + "/";
    await page.goto(base + "pages/privacy.html");
    const csp = await page.evaluate(() => chrome.runtime.getManifest().content_security_policy);
    deepStrictEqual(csp.extension_pages, "script-src 'self'; object-src 'self'");
    await page.evaluate((path) => {
      globalThis.probeWorker = new Worker(chrome.runtime.getURL(path), { type: "module" });
    }, script);
    const limit = Date.now() + 10000;
    let worker;
    while (!worker && Date.now() < limit) {
      worker = page.workers().find((w) => w.url() === base + script);
      if (!worker) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    ok(worker, "没有找到实际扩展的模块线程");
    const probe = await worker.evaluate(probeFonts);
    console.log(JSON.stringify({ browser: await browser.version(), script, csp, ...probe }));
    deepStrictEqual(probe.latin, { count: 8, distinct: 8, empty: 0 });
    if (Deno.args.includes("--expect-no-cjk")) deepStrictEqual(probe.hasCjk, false);
    if (Deno.args.includes("--expect-cjk")) deepStrictEqual(probe.hasCjk, true);
    await page.evaluate(() => globalThis.probeWorker.terminate());
    if (!fontsOnly) {
      const { checkOcr } = await import("./studio_ocr_engine_browser.js");
      await checkOcr(page, probe);
    }
    deepStrictEqual(external, []);
    console.log(fontsOnly ? "已核查线程字体，未运行识别" : "已核查线程字体及独立像素识别");
  } finally {
    await browser?.close();
    await Deno.remove(profile, { recursive: true });
  }
}

if (import.meta.main) await browserCheck();
