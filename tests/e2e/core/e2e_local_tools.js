#!/usr/bin/env -S deno run --cached-only --allow-read --allow-write --allow-env --allow-run --allow-sys --allow-net=127.0.0.1,localhost
// SPDX-License-Identifier: GPL-3.0-or-later
// 只用独立无头扩展页。剪贴板留在页面内，实际下载随临时配置一起清理。
import { join } from "@std/path";
import {
  assert,
  guardPageNetwork,
  startIsolatedBrowser,
  waitFor,
} from "../helpers/tab_full_text_test_helpers.js";

const desktop = { width: 1440, height: 1000 };
const search = "#json-tree-search";
const row = (key) => `.json-row[data-json-key="${key}"]`;
const sample = String
  .raw`{"rows":[{"a.b":{"":"甲\n乙","empty":"","large":9007199254740993,"NeedleKey":7,"label":"前NEEDLE后 needle"}}],"end":"Needle"}`;
const link = "https://qr.example.invalid/确认?token=synthetic-only&lang=日本語#演示🔎";

function installGuards() {
  const writes = [];
  let violations = 0;
  const deny = () => {
    violations++;
    return false;
  };
  const clipboard = Object.freeze({
    read: deny,
    readText: deny,
    writeText(text) {
      writes.push(text);
      return Promise.resolve();
    },
    async write(items) {
      if (items.length !== 1) return deny();
      writes.push(await items[0].getType("image/png"));
    },
  });
  // 在业务脚本加载前同时封住异步接口和旧版复制降级路径。
  Object.defineProperty(navigator, "clipboard", { value: clipboard });
  const command = document.execCommand;
  function guardedCommand(name, ...args) {
    if (/^(copy|cut|paste)$/i.test(name)) return deny();
    return command.call(document, name, ...args);
  }
  Object.defineProperty(document, "execCommand", { value: guardedCommand });
  for (const type of ["copy", "cut", "paste"]) {
    document.addEventListener(type, (event) => {
      event.preventDefault();
      deny();
    }, true);
  }
  globalThis.open = () => {
    deny();
    return null;
  };
  globalThis.__localTools = {
    writes,
    safe: () =>
      navigator.clipboard === clipboard && document.execCommand === guardedCommand &&
      !violations && !writes.length,
  };
}

async function checkGuards(page) {
  assert(
    await page.evaluate(() => globalThis.__localTools?.safe()),
    "剪贴板替身未就绪，或出现非预期的剪贴板操作或开窗请求",
  );
}

async function copy(page, selector, expected) {
  await checkGuards(page);
  await page.click(selector);
  // 单独等写入次数，空串也必须产生恰好一次写入。
  await waitFor(
    () => page.evaluate(() => globalThis.__localTools.writes.length),
    `${selector} 没有写入页面剪贴板`,
    3000,
  );
  const matched = await page.evaluate(async (expected) => {
    const actual = globalThis.__localTools.writes.shift();
    if (typeof expected === "string") return actual === expected;
    if (!(actual instanceof Blob) || actual.type !== "image/png") return false;
    const bytes = new Uint8Array(await actual.arrayBuffer());
    return bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]);
  }, typeof expected === "string" ? expected : Array.from(expected));
  assert(matched, `${selector} 复制内容不正确`);
  await checkGuards(page);
}

async function replaceText(page, selector, text) {
  await page.focus(selector);
  await page.$eval(selector, (input) => input.select());
  await page.keyboard.sendCharacter(text);
  assert(
    await page.$eval(selector, (input, value) => input.value === value, text),
    `${selector} 输入未完整送达`,
  );
}

async function waitStatus(page, expected, messageKey) {
  const state = await waitFor(
    () => page.$eval("#tool-status", (node) => node.textContent.trim() && node.dataset.state),
    "本地工具没有返回处理状态",
  );
  assert(state === expected, `本地工具状态应为 ${expected}，实际为 ${state}`);
  if (messageKey) {
    assert(
      await page.$eval("#tool-status", (node, key) => {
        const text = BrowserToolboxI18n.message(key);
        return text !== key && node.textContent === text.replace("{limit}", "2330");
      }, messageKey),
      `状态提示未使用预期文案 ${messageKey}`,
    );
  }
  const enabled = expected === "valid";
  assert(
    await page.evaluate(
      (enabled) =>
        ["tool-copy", "tool-download"].every((id) =>
          document.getElementById(id).disabled === !enabled
        ),
      enabled,
    ),
    "复制、下载按钮与处理结果不一致",
  );
}

async function checkNarrowDark(page, visible) {
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  for (const width of [390, 320]) {
    await page.setViewport({ width, height: 850 });
    const layout = await page.evaluate(async (visible) => {
      await document.fonts.ready;
      const root = document.documentElement;
      const source = document.querySelector("#tool-input-pane");
      const result = document.querySelector("#tool-result-workspace");
      const style = getComputedStyle(root);
      const palette = BrowserToolboxTheme.getPalette(root.dataset.btTheme, true);
      const channels = getComputedStyle(source).backgroundColor.match(/\d+/g);
      const viewport = root.clientWidth;
      const fits = (element) => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.left >= -1 && box.right <= viewport + 1;
      };
      const containers = [
        root,
        document.body,
        source,
        result,
        ...document.querySelectorAll(
          ".workbench-board, .json-tree-controls, .qr-stage:not([hidden])",
        ),
      ];
      return {
        dark: matchMedia("(prefers-color-scheme: dark)").matches &&
          style.getPropertyValue("--bt-text").trim() === palette.text &&
          style.getPropertyValue("--bt-accent").trim() === palette.accent &&
          channels.length === 3 && channels.every((n) => Number(n) < 128),
        stacked: source.getBoundingClientRect().bottom <= result.getBoundingClientRect().top + 1,
        overflow: Math.max(...containers.map((node) => node.scrollWidth - node.clientWidth)),
        clipped: visible.filter((selector) => !fits(document.querySelector(selector))),
      };
    }, visible);
    assert(
      layout.dark && layout.stacked && layout.overflow <= 1 && !layout.clipped.length,
      `${width}px 深色窄屏布局异常 ${JSON.stringify(layout)}`,
    );
  }
  await page.setViewport(desktop);
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
}

async function checkMatch(page, key, position, scope = "all") {
  const match = await page.evaluate(() => {
    const tree = document.querySelector("#json-result-tree");
    const current = tree.querySelectorAll('.json-row[aria-current="true"]');
    const marks = (selector) =>
      [...tree.querySelectorAll(selector)].map((node) => node.textContent).join("|");
    return {
      key: current.length === 1 && current[0].querySelector("mark") && current[0].dataset.jsonKey,
      count: document.querySelector("#json-tree-count").textContent.match(/\d+/g)?.join("/"),
      keys: marks(".token-key mark"),
      values: marks(".token-string mark"),
      scope: document.querySelector("#json-tree-scope").value,
    };
  });
  assert(
    match.scope === scope && match.key === key && match.count === position &&
      match.keys === (scope === "values" ? "" : "Needle") &&
      match.values === (scope === "keys" ? "" : "NEEDLE|needle|Needle"),
    `JSON 树 ${scope} 应定位到 ${position} 的 ${key}，并准确高亮原文`,
  );
}

async function testJson(page) {
  await replaceText(page, "#tool-input", sample);
  await waitStatus(page, "valid");
  const folded = () =>
    page.evaluate(() => {
      const tree = document.querySelector("#json-result-tree");
      return tree.querySelectorAll(".json-row").length === 1 &&
        tree.querySelector('.json-toggle[aria-expanded="false"]') !== null;
    });
  await page.click("#json-fold-all");
  assert(await folded(), "全部折叠后只能剩下根节点");
  await replaceText(page, search, "needle");
  await checkMatch(page, "NeedleKey", "1/3");
  await page.keyboard.press("Enter");
  await checkMatch(page, "label", "2/3");
  await page.keyboard.down("Shift");
  try {
    await page.keyboard.press("Enter");
  } finally {
    await page.keyboard.up("Shift");
  }
  await checkMatch(page, "NeedleKey", "1/3");
  assert(
    await page.evaluate(() => document.activeElement.id === "json-tree-search"),
    "键盘查找不应移走搜索框焦点",
  );
  await page.click("#json-tree-prev");
  await checkMatch(page, "end", "3/3");
  await page.click("#json-tree-next");
  await checkMatch(page, "NeedleKey", "1/3");
  await page.select("#json-tree-scope", "keys");
  await checkMatch(page, "NeedleKey", "1/1", "keys");
  await page.select("#json-tree-scope", "values");
  await checkMatch(page, "label", "1/2", "values");
  await page.select("#json-tree-scope", "all");
  await checkMatch(page, "NeedleKey", "1/3");

  const more = `${row("NeedleKey")} .json-copy-options`;
  await page.click(more);
  await checkNarrowDark(page, [
    search,
    "#json-tree-scope",
    "#json-tree-prev",
    "#json-tree-next",
    '.json-row[aria-current="true"] mark',
    ".json-copy-path",
    ".json-copy-jsonpath",
    ".json-copy-value",
  ]);
  await page.keyboard.press("Escape");
  assert(
    await page.evaluate(
      (selector) =>
        document.activeElement.matches(selector) && !document.querySelector(".json-copy-actions"),
      more,
    ),
    "退出复制选项应还原焦点，保留查询",
  );
  await page.focus(search);
  await page.keyboard.press("Escape");
  assert(
    await folded() &&
      await page.evaluate(() =>
        !document.querySelector("#json-tree-search").value &&
        !document.querySelector("#json-tree-count").textContent &&
        !document.querySelector('#json-result-tree :is(mark, [aria-current="true"])')
      ),
    "取消查找应清除高亮并恢复手动折叠",
  );
  await page.click("#json-fold-all");
  const toggle = `${row("rows")} .json-toggle`;
  await page.click(toggle);
  assert(!await page.$(row("empty")) && await page.$(row("end")), "收起分支影响了其他节点");
  await page.click(toggle);
  for (
    const [key, type, expected] of [
      ["", "path", 'rows[0]["a.b"][""]'],
      ["", "jsonpath", '$.rows[0]["a.b"][""]'],
      ["", "value", "甲\n乙"],
      ["large", "value", "9007199254740993"],
      ["empty", "value", ""],
    ]
  ) {
    await page.click(`${row(key)} .json-copy-options`);
    await copy(page, `${row(key)} .json-copy-${type}`, expected);
    assert(!await page.$(".json-copy-actions"), "复制后操作组没有关闭");
  }

  await replaceText(page, search, "needle");
  await checkMatch(page, "NeedleKey", "1/3");
  await replaceText(page, "#tool-input", '{"unfinished":');
  const invalidated = () =>
    page.evaluate(() =>
      !document.querySelector("#json-result-tree").childElementCount &&
      !document.querySelector("#tool-output").textContent &&
      !document.querySelector("#json-tree-count").textContent &&
      [
        "json-tree-search",
        "json-tree-scope",
        "json-tree-prev",
        "json-tree-next",
        "json-fold-all",
        "tool-copy",
        "tool-download",
      ].every((id) => document.getElementById(id).disabled)
    );
  assert(await invalidated(), "新输入等待解析期间仍可操作旧的 JSON 结果");
  await waitStatus(page, "error");
  assert(await invalidated(), "JSON 解析错误后恢复了旧结果或操作入口");
  await page.click("#tool-input-clear");
  await replaceText(page, "#tool-input", '{"ok":true}');
  await waitStatus(page, "valid");
  assert(await page.$(row("ok")) && await page.$("#json-tree-search:enabled"), "JSON 修正后未恢复");
}

async function chooseImage(page, file) {
  const [chooser] = await Promise.all([
    page.waitForFileChooser({ timeout: 5000 }),
    page.click("#tool-file-trigger"),
  ]);
  await chooser.accept([file]);
}

async function checkQrEmpty(page) {
  assert(
    await page.evaluate(() => {
      const output = document.querySelector("#tool-output");
      return output.hidden && !output.textContent &&
        ["qr-preview", "qr-source-preview"].every((id) => {
          const image = document.getElementById(id);
          return image.hidden && !image.width;
        }) && document.querySelector("#tool-download").disabled &&
        document.querySelector("#tool-copy").disabled;
    }),
    "二维码结果失效后仍显示旧内容或可导出",
  );
}

async function testQr(page, directory, download, reopen) {
  await checkQrEmpty(page);
  await replaceText(page, "#tool-input", link);
  await waitStatus(page, "valid", "toolQrCreated");
  const side = await page.$eval(
    "#qr-preview",
    (canvas) => !canvas.hidden && canvas.width === canvas.height && canvas.width,
  );
  assert(side > 0, "未生成正方形二维码预览");
  await checkNarrowDark(page, ["#tool-input", "#qr-preview", "#tool-copy", "#tool-download"]);
  await checkGuards(page);
  await download();
  const png = join(directory, "browser-toolbox-qr.png");
  const bytes = await Deno.readFile(png);
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert(
    bytes.length > 24 && header.getUint32(0) === 0x89504E47 &&
      header.getUint32(4) === 0x0D0A1A0A && header.getUint32(12) === 0x49484452 &&
      header.getUint32(16) === side && header.getUint32(20) === side,
    "实际下载的 PNG 文件头或尺寸与预览不符",
  );
  await copy(page, "#tool-copy", bytes);
  // 字符数未超限，但 UTF-8 恰好超过 2330 字节一字节。
  await replaceText(page, "#tool-input", "码".repeat(777));
  await checkQrEmpty(page);
  await waitStatus(page, "error", "toolQrTextLimit");
  await checkQrEmpty(page);
  assert(await page.$('#tool-input[aria-invalid="true"]'), "超限文本未标记为无效");

  // 在全新文档里重新选取磁盘上的原始下载文件，防止复用生成时保留的明文。
  await reopen();
  assert(await page.$eval("#tool-input", (node) => !node.value), "新页面不应保留生成内容");
  await page.click('[data-segment="qr-mode"] [data-value="decode"]');
  await checkQrEmpty(page);
  await chooseImage(page, png);
  await waitStatus(page, "valid", "toolQrRead");
  assert(
    await page.evaluate((text) => {
      const output = document.querySelector("#tool-output");
      const image = document.querySelector("#qr-source-preview");
      return !output.hidden && output.textContent === text && !output.childElementCount &&
        !image.hidden && image.width > 0 && !document.querySelector("#tool-file").files.length &&
        !document.querySelector("#tool-result-workspace a");
    }, link),
    "二维码选图往返不一致，或敏感链接未作为纯文本显示",
  );
  await checkNarrowDark(page, ["#tool-file-trigger", "#qr-source-preview", "#tool-output"]);
  await copy(page, "#tool-copy", link);
  // 有的原生解码器仍可读出缺少尾部字节的 PNG，不能依靠解码成功来判断文件完整。
  const incomplete = join(directory, "missing-iend-byte.png");
  await Deno.writeFile(incomplete, bytes.subarray(0, bytes.length - 1));
  await chooseImage(page, incomplete);
  await waitStatus(page, "error", "toolQrInvalidImage");
  await checkQrEmpty(page);
  await chooseImage(page, png);
  await waitStatus(page, "valid", "toolQrRead");
  assert(await page.$eval("#tool-output", (node) => node.textContent) === link,
    "选回完整图片后未恢复识别");
  const broken = join(directory, "truncated.png");
  await Deno.writeFile(broken, bytes.subarray(0, 16));
  await chooseImage(page, broken);
  await waitStatus(page, "error", "toolQrInvalidImage");
  await checkQrEmpty(page);
}

async function main() {
  const started = await startIsolatedBrowser(0, ["--disable-sync"]);
  try {
    const { browser, userDataDir } = started;
    const target = browser.targets().find((item) =>
      item.type() === "service_worker" && item.url().endsWith("/background_scripts/main.js")
    );
    assert(target, "未找到隔离扩展后台");
    const base = "chrome-extension://" + new URL(target.url()).hostname;
    const client = await browser.target().createCDPSession();
    const downloads = [], completed = new Set();
    client.on("Browser.downloadWillBegin", ({ guid, suggestedFilename, url }) => {
      downloads.push({
        guid,
        local: url.startsWith("blob:" + base + "/") &&
          suggestedFilename === "browser-toolbox-qr.png",
      });
    });
    client.on("Browser.downloadProgress", ({ guid, state }) => {
      if (state === "completed") completed.add(guid);
    });
    await client.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });

    const page = await browser.newPage();
    const blocked = [];
    let errors = 0, expectedUrl;
    page.setDefaultTimeout(15000);
    page.on("pageerror", () => errors++);
    page.on("console", (message) => {
      if (message.type() === "error") errors++;
    });
    // 记录瞬时开窗和改址，不能只检查最后一次 URL。日志中不输出请求地址或工具内容。
    browser.on("targetcreated", (item) => {
      if (item.type() === "page") blocked.push(true);
    });
    browser.on("targetchanged", (item) => {
      if (item.type() === "page" && item.url() !== expectedUrl) blocked.push(true);
    });
    page.on("framenavigated", (frame) => {
      if (frame.url() !== expectedUrl) blocked.push(true);
    });
    await guardPageNetwork(page, base, blocked);
    await page.evaluateOnNewDocument(installGuards);
    await page.setViewport(desktop);
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    const verifyPage = async () => {
      await checkGuards(page);
      assert(!errors, "工具页出现未处理异常或控制台错误");
      assert(!blocked.length && page.url() === expectedUrl, "工具尝试联网、导航或打开其他标签");
    };

    let context = await target.worker();
    const locales = ["en", "zh_CN", "zh_TW", "ja", "es"];
    for (const [index, language] of locales.entries()) {
      // 仅调整临时、已禁用同步的浏览器配置，按实际工具页初始化流程加载五语文案。
      await context.evaluate(async (language) => {
        const store = chrome.storage.sync;
        const { browserToolboxSettings: settings = {} } = await store.get("browserToolboxSettings");
        await store.set({
          browserToolboxSettings: { ...settings, general: { ...settings.general, language } },
        });
      }, language);
      const open = async (tool) => {
        expectedUrl = `${base}/pages/tools/index.html?tool=${tool}&source=action`;
        if (page.url() === expectedUrl) await page.reload({ waitUntil: "load" });
        else await page.goto(expectedUrl, { waitUntil: "load" });
        await page.waitForSelector(`body[data-tool-ready="true"][data-tool-id="${tool}"]`);
        assert(
          await page.evaluate(
            (locale) => document.documentElement.lang === locale.replace("_", "-"),
            language,
          ),
          `${tool} 未应用 ${language}`,
        );
        await verifyPage();
      };
      console.log(`检查 ${language} JSON 树、键盘查找和复制`);
      await open("json.format");
      context = page;
      await testJson(page);
      await verifyPage();
      console.log(`检查 ${language} 二维码生成、下载和本地识别`);
      await open("qr.code");
      const directory = await Deno.makeTempDir({ dir: userDataDir, prefix: "qr-" });
      await testQr(page, directory, async () => {
        assert(downloads.length === index, "用户点击前出现意外下载");
        // 让 Chrome 按真实文件名落盘，文件选择器据此识别 MIME 类型。
        await client.send("Browser.setDownloadBehavior", {
          behavior: "allow",
          downloadPath: directory,
          eventsEnabled: true,
        });
        try {
          await page.click("#tool-download");
          await waitFor(() => completed.has(downloads[index]?.guid), "二维码 PNG 实际下载未完成");
          assert(downloads[index].local, "二维码没有通过本地 Blob 下载预期 PNG");
        } finally {
          await client.send("Browser.setDownloadBehavior", {
            behavior: "deny",
            eventsEnabled: true,
          });
        }
      }, async () => {
        await verifyPage();
        await open("qr.code");
      });
      await verifyPage();
      assert(downloads.length === index + 1, "一次操作产生额外下载");
    }
  } finally {
    await started.close();
  }
  console.log("通过 JSON 树、二维码 PNG 往返、五语深色窄屏和本地操作检查");
}

if (import.meta.main) await main();
