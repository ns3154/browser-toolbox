// SPDX-License-Identifier: GPL-3.0-or-later
// 使用独立合成浏览器复现指针资源删除竞态和提交响应丢失，不访问系统剪贴板。
import * as path from "@std/path";
// deno-lint-ignore no-import-prefix no-unversioned-import
import puppeteer from "npm:puppeteer";
import { buildArtifacts } from "../../../scripts/release/release_artifacts.js";

const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH");
const reportPath = Deno.env.get("BROWSER_TOOLBOX_CURSOR_RETENTION_REPORT");
if (!executablePath) throw new Error("缺少 Chrome for Testing 路径");
const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-cursor-retention-" });
const report = { status: "running", source: "synthetic", checks: [], pageErrors: [] };
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const dataUrl = `data:image/png;base64,${png}`;
const originalId = "browserToolboxCursor-12345678";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
async function until(predicate, label) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await wait(50);
  }
  throw new Error(label);
}
let browser;
let page;
try {
  const output = path.join(temporary, "build");
  await buildArtifacts({ output });
  const extension = path.join(output, "browser-toolbox");
  const imagePath = path.join(temporary, "synthetic.png");
  await Deno.writeFile(imagePath, Uint8Array.from(atob(png), (value) => value.charCodeAt(0)));
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    protocolTimeout: 30000,
    userDataDir: path.join(temporary, "profile"),
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost",
    ],
  });
  report.chrome = await browser.version();
  const target = await browser.waitForTarget((item) =>
    item.type() === "service_worker" && item.url().endsWith("/background_scripts/main.js")
  );
  const worker = await target.worker();
  const extensionId = new URL(target.url()).host;
  await until(
    () => worker.evaluate(() => Boolean(globalThis.BrowserToolboxConfigurationWriterInstance)),
    "后台未启动",
  );
  const other = await browser.newPage();
  await other.goto(`chrome-extension://${extensionId}/pages/mouse_options.html#appearance`);
  await other.waitForFunction(
    () => document.querySelector("main")?.dataset.settingsReady === "true",
    { polling: 50 },
  );

  const seed = async () => {
    await worker.evaluate(async ({ id, asset }) => {
      const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
      const current = await writer.read();
      await chrome.storage.local.set({ [id]: asset });
      const toolbox = structuredClone(current.toolboxSource.value);
      toolbox.cursor = { enabled: true, localAssetId: id, hotspotX: 0, hotspotY: 0 };
      await writer.commit({ toolbox, baseline: { toolbox: current.toolboxSource.value } });
    }, { id: originalId, asset: dataUrl });
    // 新建目标失败时不把上一页的过期句柄传给下一项，保留首个协议错误。
    if (page) {
      const previous = page;
      page = null;
      await previous.close();
      await until(() => previous.isClosed(), "上一设置页未关闭");
    }
    page = await browser.newPage();
    page.on("pageerror", (failure) => report.pageErrors.push(failure.message));
    await page.goto(`chrome-extension://${extensionId}/pages/mouse_options.html#appearance`);
    await page.bringToFront();
    await page.waitForFunction(
      () => document.querySelector("main")?.dataset.settingsReady === "true",
      { polling: 50 },
    );
    await until(
      () => page.$eval("#cursor-enabled", (element) => element.checked),
      "合成指针未加载",
    );
  };
  const uploadPointer = async () => {
    await (await page.$("#cursor-file")).uploadFile(imagePath);
    await until(
      () => page.$eval("#save-settings", (element) => !element.disabled),
      "指针选择未成为草稿",
    );
  };
  const save = async () => {
    await page.$eval("#save-settings", (element) => element.click());
    await until(() =>
      page.evaluate(() => {
        const main = document.querySelector(".browser-toolbox-main");
        return !main.hasAttribute("inert") &&
          (document.querySelector("#settings-error").textContent ||
            document.querySelector("#save-status").textContent);
      }), "保存未结束");
  };
  const currentCursor = async () => {
    return await worker.evaluate(async () => {
      const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
      const current = await writer.read();
      const id = current.toolboxSource.value.cursor.localAssetId;
      return {
        id,
        cursor: current.toolboxSource.value.cursor,
        value: id ? (await chrome.storage.local.get(id))[id] : null,
      };
    });
  };
  const oldAsset = async () => {
    return await page.evaluate(async (id) => (await chrome.storage.local.get(id))[id], originalId);
  };
  const check = async (name, task) => {
    console.log(`开始：${name}`);
    try {
      await task();
      report.checks.push({ name, status: "passed" });
      console.log(`通过：${name}`);
    } catch (failure) {
      report.checks.push({ name, status: "failed", error: failure.message });
      console.error(`失败：${name}: ${failure.message}`);
    }
  };
  const restoreOriginalFromOther = async () => {
    return await other.evaluate(async (id) => {
      const client = globalThis.BrowserToolboxConfigurationClientInstance;
      const current = await client.read();
      const toolbox = structuredClone(current.toolboxSource.value);
      toolbox.cursor = { enabled: true, localAssetId: id, hotspotX: 0, hotspotY: 0 };
      const result = await client.commit({
        toolbox,
        baseline: { toolbox: current.toolboxSource.value },
      });
      return result.toolboxSource.value.cursor.localAssetId;
    }, originalId);
  };

  const reviewOriginalCursor = async () => {
    await page.$eval("#local-cursor-refresh", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-select", (element) => element.options.length > 0),
      "图片列表未加载",
    );
    while (
      !await page.$eval(
        "#local-cursor-select",
        (element, key) => [...element.options].some((option) => option.value === key),
        originalId,
      )
    ) {
      assert(
        await page.$eval("#local-cursor-more", (element) => !element.hidden),
        "原图片不在列表",
      );
      const previousCount = await page.$eval(
        "#local-cursor-select",
        (element) => element.options.length,
      );
      await page.$eval("#local-cursor-more", (element) => element.click());
      await until(
        () =>
          page.$eval(
            "#local-cursor-select",
            (element, count) => element.options.length > count,
            previousCount,
          ),
        "加载图片后续页面失败",
      );
    }
    await page.$eval("#local-cursor-select", (element, key) => {
      element.value = key;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, originalId);
    await page.$eval("#local-cursor-view", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-export", (element) => !element.disabled),
      "图片未查看",
    );
    assert(
      await page.$eval("#local-cursor-preview", (element) => !element.hidden),
      "图片未成功解码",
    );
  };

  const createPointerBackup = async (asset = dataUrl) => {
    await seed();
    await page.evaluate(({ id, value }) => chrome.storage.local.set({ [id]: value }), {
      id: originalId,
      value: asset,
    });
    const previous = await page.evaluate(() =>
      BrowserToolboxConfigurationClientInstance.request("list-import-backups")
    );
    const payload = await page.evaluate(() =>
      BrowserToolboxSettingsMigrations.createExportPayload(
        structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS),
      )
    );
    const file = path.join(temporary, `synthetic-backup-${crypto.randomUUID()}.json`);
    await Deno.writeTextFile(file, JSON.stringify(payload));
    await (await page.$("#import-settings")).uploadFile(file);
    await page.waitForFunction(() => document.querySelector("#import-preview-dialog")?.open, {
      polling: 50,
    });
    await page.$eval("#import-preview-confirm", (element) => element.click());
    await until(() =>
      page.evaluate(() =>
        !document.querySelector("#import-preview-dialog")?.open &&
        !document.querySelector(".browser-toolbox-main").hasAttribute("inert")
      ), "备份准备导入未完成");
    const backups = await page.evaluate(() =>
      BrowserToolboxConfigurationClientInstance.request("list-import-backups")
    );
    const backup = backups.find((item) => !previous.some((old) => old.key === item.key));
    assert(backup?.status === "valid" && backup.cursorAssetPresent, "未创建包含图片的备份");
    await until(
      () => page.$eval("#import-backup-refresh", (element) => !element.disabled),
      "备份列表仍在刷新",
    );
    await page.$eval("#import-backup-refresh", (element) => element.click());
    await until(
      () =>
        page.evaluate((key) =>
          !document.querySelector("#import-backup-refresh").disabled &&
          [...document.querySelector("#import-backup-select").options].some((option) =>
            option.value === key
          ), backup.key),
      "备份未列出或刷新未结束",
    );
    await page.$eval("#import-backup-select", (element, key) => {
      element.value = key;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, backup.key);
    await page.$eval('button[data-section="backupAbout"]', (element) => element.click());
    return backup.key;
  };

  // 用真实 PNG 解码，只控制完成通知的先后。每次 seed 都创建新页面，隔离拦截器。
  const startCursorRace = async () => {
    await seed();
    await page.evaluate(() => {
      const decode = globalThis.createImageBitmap.bind(globalThis);
      const releases = new Map();
      const bitmaps = new Map();
      globalThis.createImageBitmap = async (blob) => {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const url = "data:image/png;base64," + btoa(String.fromCharCode(...bytes));
        const bitmap = globalThis.__cursorRace.mismatch
          ? await decode(blob, { resizeWidth: 1, resizeHeight: 1 })
          : await decode(blob);
        bitmaps.set(url, bitmap);
        await new Promise((resolve, reject) => {
          releases.set(url, (ok) => {
            releases.delete(url);
            if (ok) resolve();
            else {
              bitmap.close();
              reject(new Error("合成解码失败"));
            }
          });
        });
        return bitmap;
      };
      globalThis.__cursorRace = {
        releases,
        bitmaps,
        mismatch: false,
        choose(width) {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = 2;
          const url = canvas.toDataURL();
          const bytes = Uint8Array.from(atob(url.split(",")[1]), (c) => c.charCodeAt(0));
          const transfer = new DataTransfer();
          transfer.items.add(new File([bytes], "synthetic.png", { type: "image/png" }));
          const input = document.querySelector("#cursor-file");
          input.files = transfer.files;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
          return url;
        },
      };
      const x = document.querySelector("#cursor-hotspot-x");
      x.value = "7";
      x.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const chooseHeld = async (width) => {
    const url = await page.evaluate((w) => globalThis.__cursorRace.choose(w), width);
    await until(
      () => page.evaluate((src) => globalThis.__cursorRace.releases.has(src), url),
      "未进入受控解码",
    );
    return url;
  };
  const releaseDecode = async (src, ok = true) => {
    await page.evaluate(async (src, ok) => {
      globalThis.__cursorRace.releases.get(src)(ok);
      // 等待解码、竞速和事件处理器的微任务全部结束。
      await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          channel.port2.close();
          resolve();
        };
        channel.port2.postMessage(null);
      });
      const bitmap = globalThis.__cursorRace.bitmaps.get(src);
      if (bitmap.width || bitmap.height) throw new Error("位图未及时释放");
    }, src, ok);
  };
  const assertDraft = async (src, blocked, error = "") => {
    assert(
      await page.evaluate((src, blocked, error) =>
        document.querySelector("#cursor-preview").src === src &&
        document.querySelector("#cursor-enabled").checked &&
        document.querySelector("#cursor-hotspot-x").value === "7" &&
        document.querySelector("#dirty-status").textContent.length > 0 &&
        document.querySelector("#save-settings").disabled === blocked &&
        document.querySelector("#cursor-file-error").textContent ===
          (error ? BrowserToolboxI18n.message(error) : ""), src, blocked, error),
      "指针预览、错误、保存状态或其他草稿被覆盖",
    );
  };

  const prepareRollbackRace = async () => {
    await startCursorRace();
    // 去掉助手预设的热点草稿，防止已有的脏草稿保护掩盖选图竞态。
    await page.$eval("#discard-changes", (button) => button.click());
    await until(() => page.evaluate((url) =>
      !document.querySelector(".browser-toolbox-main").inert &&
      !document.querySelector("#dirty-status").textContent &&
      document.querySelector("#cursor-preview").src === url &&
      document.querySelector("#cursor-hotspot-x").value === "0" &&
      !document.querySelector("#configuration-rollback").disabled, dataUrl),
    "未恢复干净的合成设置页");
    await page.evaluate(async () => {
      const client = globalThis.BrowserToolboxConfigurationClientInstance;
      const request = client.request.bind(client);
      const snapshot = async () => {
        const { revision, toolboxSource, keyboard } = await client.read();
        return JSON.stringify([revision, toolboxSource.value, keyboard]);
      };
      const before = await snapshot();
      const gate = globalThis.__cursorRace.rollback = {
        calls: 0,
        commits: 0,
        unchanged: async () => before === await snapshot(),
      };
      const held = new Promise((resolve) => gate.release = resolve);
      client.request = async (action, input) => {
        // 全程截住回退，包括迟到或重复请求，绝不转发给后台。
        if (action === "rollback") {
          gate.calls++;
          return await held;
        }
        if (action === "commit") gate.commits++;
        return await request(action, input);
      };
    });
  };

  await check("准备兼容回退期间拒绝换图、重置和保存，释放后可换图保存", async () => {
    await prepareRollbackRace();
    try {
      await page.$eval("#configuration-rollback", (button) => button.click());
      await until(() => page.evaluate(() => globalThis.__cursorRace.rollback.calls === 1),
        "未进入合成回退请求");
      assert(await page.evaluate((url) => {
        const main = document.querySelector(".browser-toolbox-main");
        const status = document.querySelector("#save-status");
        const previous = status.textContent;
        const read = FileReader.prototype.readAsDataURL;
        let reads = 0;
        FileReader.prototype.readAsDataURL = function (file) {
          reads++;
          return read.call(this, file);
        };
        try {
          if (!main.inert) return false;
          globalThis.__cursorRace.choose(19);
          document.querySelector("#reset-cursor").dispatchEvent(new MouseEvent("click"));
          document.querySelector("#save-settings").dispatchEvent(new MouseEvent("click"));
          return main.inert && reads === 0 && !document.querySelector("#cursor-file").value &&
            document.querySelector("#cursor-enabled").checked &&
            document.querySelector("#cursor-preview").src === url &&
            !document.querySelector("#dirty-status").textContent &&
            document.querySelector("#save-settings").disabled && status.textContent === previous;
        } finally {
          FileReader.prototype.readAsDataURL = read;
        }
      }, dataUrl), "挂起期间未锁定主区或受理了指针操作");
      assert(await page.evaluate(async () =>
        await globalThis.__cursorRace.rollback.unchanged() &&
        document.querySelector(".browser-toolbox-main").inert), "回退提前解锁或写入配置");
    } finally {
      await page.evaluate(() => globalThis.__cursorRace.rollback.release());
    }
    await until(() => page.evaluate(() =>
      !document.querySelector(".browser-toolbox-main").inert &&
      !document.querySelector("#configuration-rollback").disabled), "回退未结束");
    assert(await page.evaluate(async (url) => {
      const gate = globalThis.__cursorRace.rollback;
      return gate.calls === 1 && gate.commits === 0 && await gate.unchanged() &&
        document.querySelector("#configuration-status").textContent ===
          BrowserToolboxI18n.message("configurationRollbackPrepared") &&
        document.querySelector("#cursor-preview").src === url &&
        document.querySelector("#cursor-enabled").checked &&
        !document.querySelector("#dirty-status").textContent;
    }, dataUrl) && await oldAsset() === dataUrl, "回退结束后原配置、原图或状态异常");
    const next = await chooseHeld(20);
    await releaseDecode(next);
    assert(await page.evaluate((src) =>
      document.querySelector("#cursor-preview").src === src &&
      !document.querySelector("#save-settings").disabled, next), "回退后换图未成为草稿");
    await save();
    const current = await currentCursor();
    assert(current.id !== originalId && current.value === next && current.cursor.enabled &&
      current.cursor.hotspotX === 0 && await oldAsset() === dataUrl, "新图未保存或旧图丢失");
  });

  await check("无其他草稿时，指针解码中也不能发起兼容回退", async () => {
    await prepareRollbackRace();
    const next = await chooseHeld(21);
    try {
      assert(await page.evaluate(() => {
        const clean = !document.querySelector("#dirty-status").textContent;
        document.querySelector("#configuration-rollback").dispatchEvent(new MouseEvent("click"));
        return clean && globalThis.__cursorRace.rollback.calls === 0 &&
          !document.querySelector(".browser-toolbox-main").inert;
      }), "选图中发起了回退或存在其他草稿");
    } finally {
      await page.evaluate(() => globalThis.__cursorRace.rollback.release());
      await releaseDecode(next);
    }
    assert(await page.evaluate(async (src) => {
      const gate = globalThis.__cursorRace.rollback;
      return await gate.unchanged() && gate.calls === 0 && gate.commits === 0 &&
        document.querySelector("#cursor-preview").src === src &&
        !document.querySelector("#save-settings").disabled &&
        Boolean(document.querySelector("#dirty-status").textContent);
    }, next) && await oldAsset() === dataUrl, "选图完成后补发了回退、丢失草稿或提前落盘");
  });

  for (const oldFirst of [false, true]) {
    const title = oldFirst
      ? "新文件读取中初始化旧图先返回，不能解除保存限制或取消新选择"
      : "替换图已成为草稿，初始化旧图迟到不能覆盖预览或保存快照";
    await check(title, async () => {
      await seed();
      // seed 已完成合成数据准备。仅在下一份全新文档的初读交付前暂停。
      const hook = await page.evaluateOnNewDocument((id, expected) => {
        if (globalThis !== globalThis.top || location.pathname !== "/pages/mouse_options.html") return;
        document.addEventListener("DOMContentLoaded", () => {
          const repo = globalThis.BrowserToolboxSettingsRepositoryInstance;
          const read = repo.readLocalAsset;
          repo.readLocalAsset = async function (key) {
            repo.readLocalAsset = read;
            const value = await read.call(this, key);
            if (key !== id || value !== expected) throw new Error("初始化未读取指定合成旧图");
            await new Promise((resolve) => {
              globalThis.__releaseInitialCursor = resolve;
            });
            return value;
          };
        }, { capture: true, once: true });
      }, originalId, dataUrl);
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
      } finally {
        await page.removeScriptToEvaluateOnNewDocument(hook.identifier);
      }
      await until(
        () => page.evaluate(() => typeof globalThis.__releaseInitialCursor === "function"),
        "未截获初始化旧图",
      );
      const next = await page.evaluate((holdFile) => {
        if (document.querySelector("main").dataset.settingsReady === "true") {
          throw new Error("初读尚未返回却已完成初始化");
        }
        const x = document.querySelector("#cursor-hotspot-x");
        x.value = "7";
        x.dispatchEvent(new Event("input", { bubbles: true }));
        if (document.querySelector("#save-settings").disabled) {
          throw new Error("热点草稿未使保存可用，无法验证新选择的保存限制");
        }
        const canvas = document.createElement("canvas");
        canvas.width = 19;
        canvas.height = 2;
        const url = canvas.toDataURL("image/png");
        const bytes = Uint8Array.from(atob(url.split(",")[1]), (c) => c.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], "synthetic-next.png", { type: "image/png" }));
        const input = document.querySelector("#cursor-file");
        input.files = transfer.files;
        const inputFile = input.files[0];
        if (holdFile) {
          // 只暂停本次读取，放行后仍由原生读取器和真实解码器完成校验。
          const read = FileReader.prototype.readAsDataURL;
          FileReader.prototype.readAsDataURL = function (file) {
            if (file !== inputFile) return read.call(this, file);
            FileReader.prototype.readAsDataURL = read;
            globalThis.__releaseCursorFile = () => read.call(this, file);
          };
        }
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return url;
      }, oldFirst);
      const assertReading = async () => {
        assert(await page.evaluate(() =>
          typeof globalThis.__releaseCursorFile === "function" &&
          document.querySelector("#save-settings").disabled &&
          document.querySelector("#cursor-hotspot-x").value === "7" &&
          Boolean(document.querySelector("#dirty-status").textContent) &&
          !document.querySelector("#cursor-file-error").textContent
        ), "读取期间丢失新选择、热点或保存限制");
      };
      const waitForDraft = async () => {
        await until(
          () => page.$eval("#cursor-preview", (image, url) => image.src === url && !image.hidden, next),
          "新图未进入预览",
        );
        await assertDraft(next, false);
      };
      if (oldFirst) await assertReading();
      else await waitForDraft();
      await page.evaluate(() => globalThis.__releaseInitialCursor());
      await until(
        () => page.evaluate(() => document.querySelector("main").dataset.settingsReady === "true"),
        "旧图返回后初始化未结束",
      );
      if (oldFirst) {
        await assertReading();
        assert(await page.evaluate(() => {
          document.querySelector("#save-settings").dispatchEvent(new MouseEvent("click"));
          return !document.querySelector(".browser-toolbox-main").hasAttribute("inert");
        }), "读取期间绕过按钮仍能保存");
        await page.evaluate(() => globalThis.__releaseCursorFile());
        await waitForDraft();
      } else {
        // 初读完成后立即断言，不能等待旧预览被下一次操作修正。
        await assertDraft(next, false);
      }
      assert(await page.$eval("#cursor-preview", (image) => !image.hidden), "新图被隐藏");
      const before = await currentCursor();
      assert(before.id === originalId && before.value === dataUrl && before.cursor.hotspotX === 0,
        "草稿提前改写原配置或图片");
      await save();
      const current = await currentCursor();
      assert(current.id && current.id !== originalId && current.value === next &&
        current.cursor.enabled && current.cursor.hotspotX === 7 && current.cursor.hotspotY === 0,
        "未准确保存新图、启用状态或热点");
      assert(await oldAsset() === dataUrl, "旧图被删除或覆盖");
      assert(await page.evaluate((url) =>
        document.querySelector("#cursor-preview").src === url &&
        !document.querySelector("#cursor-preview").hidden &&
        !document.querySelector("#dirty-status").textContent &&
        !document.querySelector("#settings-error").textContent &&
        !document.querySelector("#cursor-file-error").textContent, next),
        "保存后预览、草稿或错误状态异常");
    });
  }

  await check("解码时拒绝保存，先选的图片先返回也不能解锁，最新失败保留草稿", async () => {
    await startCursorRace();
    const draft = await chooseHeld(12);
    await releaseDecode(draft);
    await assertDraft(draft, false);
    const first = await chooseHeld(13);
    const last = await chooseHeld(14);
    await releaseDecode(first);
    await assertDraft(draft, true);
    assert(await page.evaluate(() => {
      document.querySelector("#save-settings").dispatchEvent(new MouseEvent("click"));
      return !document.querySelector(".browser-toolbox-main").hasAttribute("inert");
    }), "绕过禁用按钮后仍可保存未校验图片");
    await releaseDecode(last, false);
    await assertDraft(draft, false, "cursorFileInvalid");
    assert((await currentCursor()).id === originalId, "失败后自动提交了草稿");
    await save();
    const current = await currentCursor();
    assert(current.value === draft && current.cursor.hotspotX === 7, "未保存此前草稿");
    assert(await oldAsset() === dataUrl, "旧指针丢失");
  });

  await check("选择超时后释放迟到位图，不覆盖原预览和其他草稿", async () => {
    await startCursorRace();
    const draft = await chooseHeld(12);
    await releaseDecode(draft);
    const started = Date.now();
    const late = await chooseHeld(13);
    await until(
      () => page.$eval("#cursor-file-error", (node) => Boolean(node.textContent)),
      "超时未提示上传失败",
    );
    assert(Date.now() - started < 10000, "上传超时未及时返回");
    await assertDraft(draft, false, "cursorFileInvalid");
    await releaseDecode(late);
    await assertDraft(draft, false, "cursorFileInvalid");
    assert((await currentCursor()).id === originalId && await oldAsset() === dataUrl,
      "超时改写了本机指针");
  });

  await check("读图三秒无响应时中止，旧草稿能保存，迟到读取不影响重新选图", async () => {
    await startCursorRace();
    const draft = await chooseHeld(12);
    await releaseDecode(draft);
    await assertDraft(draft, false);

    const started = Date.now();
    const late = await page.evaluate(() => {
      const race = globalThis.__cursorRace;
      const read = FileReader.prototype.readAsDataURL;
      const schedule = globalThis.setTimeout;
      const state = race.readTimeout = { reads: 0, aborts: 0, deadlines: 0 };
      // 只观察本次选择设置的真实定时器，保持原延迟和回调。
      globalThis.setTimeout = function (callback, delay, ...args) {
        if (delay === 3000) state.deadlines++;
        return schedule.call(globalThis, callback, delay, ...args);
      };
      FileReader.prototype.readAsDataURL = function (file) {
        state.reads++;
        // 模拟卡住的读取器，连中止事件也不返回，超时路径必须自行解除保存限制。
        Object.defineProperty(this, "readyState", { configurable: true, value: FileReader.LOADING });
        this.abort = () => {
          state.aborts++;
          state.elapsed = performance.now() - state.begin;
        };
        state.resume = () => new Promise((resolve, reject) => {
          delete this.readyState;
          delete this.abort;
          this.addEventListener("loadend", () => resolve(this.result), { once: true });
          this.addEventListener("error", () => reject(new Error("迟到读取失败")), { once: true });
          read.call(this, file);
        });
      };
      try {
        state.begin = performance.now();
        return race.choose(13);
      } finally {
        FileReader.prototype.readAsDataURL = read;
        globalThis.setTimeout = schedule;
      }
    });
    await assertDraft(draft, true);
    await until(
      () => page.$eval("#cursor-file-error", (node) => Boolean(node.textContent)),
      "读取无响应时未报错",
    );
    assert(Date.now() - started < 10000, "读取超时未及时返回");
    assert(await page.evaluate(() => {
      const state = globalThis.__cursorRace.readTimeout;
      return state.reads === 1 && state.deadlines === 1 && state.aborts === 1 &&
        state.elapsed >= 3000;
    }), "读取未按三秒时限中止一次，或发生重复读取");
    await assertDraft(draft, false, "cursorFileRead");
    assert((await currentCursor()).id === originalId && await oldAsset() === dataUrl,
      "读取超时改写了原指针");
    await save();
    const saved = await currentCursor();
    assert(saved.id && saved.id !== originalId && saved.value === draft &&
      saved.cursor.hotspotX === 7 && await oldAsset() === dataUrl, "旧草稿保存失败或原指针丢失");

    await page.$eval("#cursor-hotspot-y", (input) => {
      input.value = "1";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const next = await chooseHeld(14);
    await assertDraft(draft, true);
    // 在新图仍等待解码时送达旧文件的真实 load，核对旧回调不能提前解锁。
    const returned = await page.evaluate(() => globalThis.__cursorRace.readTimeout.resume());
    assert(returned === late, "未送达迟到的合成图片");
    await assertDraft(draft, true);
    await releaseDecode(next);
    await assertDraft(next, false);
    await save();
    const current = await currentCursor();
    assert(current.id && current.id !== saved.id && current.id !== originalId &&
      current.value === next && current.cursor.hotspotX === 7 && current.cursor.hotspotY === 1,
      "重新选图后保存了错误的指针");
    assert(await page.evaluate(async ({ id, draft, late }) => {
      const race = globalThis.__cursorRace;
      return race.readTimeout.aborts === 1 && !race.bitmaps.has(late) &&
        (await chrome.storage.local.get(id))[id] === draft;
    }, { id: saved.id, draft, late }) && await oldAsset() === dataUrl,
      "迟到文件进入解码、重复中止或旧资源丢失");
  });

  for (const reset of [false, true]) {
    await check(`导入旧键盘备份仍保留${reset ? "重置" : "换图"}草稿，明确保存后才生效`, async () => {
      await startCursorRace();
      const draft = await chooseHeld(18);
      await releaseDecode(draft);
      await assertDraft(draft, false);
      if (reset) await page.$eval("#reset-cursor", (element) => element.click());
      const file = path.join(temporary, `synthetic-keyboard-${reset}.json`);
      const mapping = reset ? "map x scrollUp" : "map x scrollDown";
      await Deno.writeTextFile(file, JSON.stringify({ settingsVersion: "2.4.2", keyMappings: mapping }));
      await (await page.$("#import-settings")).uploadFile(file);
      await until(() => page.$eval("#import-preview-dialog", (dialog) => dialog.open), "未出现键盘预览");
      assert(await page.evaluate(() => {
        const warning = document.querySelector("#import-preview-warning");
        return document.activeElement.id === "import-preview-cancel" && !warning.hidden &&
          warning.textContent.includes(BrowserToolboxI18n.message("settingsECursorRetained")) &&
          !warning.textContent.includes(BrowserToolboxI18n.message("settingsEDraftReplaced"));
      }), "旧键盘备份预览应明确指针修改仍留在草稿，并默认聚焦取消");
      await page.$eval("#import-preview-confirm", (element) => element.click());
      await until(() => page.evaluate((mapping) =>
        !document.querySelector("#import-preview-dialog").open &&
        !document.querySelector(".browser-toolbox-main").hasAttribute("inert") &&
        Settings.get("keyMappings") === mapping, mapping), "键盘导入未完成");
      const before = await currentCursor();
      assert(before.id === originalId && before.value === dataUrl && before.cursor.enabled &&
        before.cursor.hotspotX === 0, "键盘导入提前写入了指针草稿");
      assert(await page.evaluate((reset, draft) => {
        const image = document.querySelector("#cursor-preview");
        return image.hidden === reset && (reset ? !image.hasAttribute("src") : image.src === draft) &&
          document.querySelector("#cursor-enabled").checked === !reset &&
          document.querySelector("#cursor-hotspot-x").value === "7" &&
          Boolean(document.querySelector("#dirty-status").textContent) &&
          !document.querySelector("#save-status").textContent &&
          !document.querySelector("#save-settings").disabled;
      }, reset, draft), "键盘导入覆盖了预览或错误地标记为已保存");
      await save();
      const after = await currentCursor();
      assert(reset ? after.id === null && !after.cursor.enabled :
        after.id && after.id !== originalId && after.value === draft && after.cursor.enabled &&
          after.cursor.hotspotX === 7, "保存后的指针与导入后的预览不一致");
      assert(await oldAsset() === dataUrl, "原本机图片被删除");
    });
  }

  await check("后台设置页可直接解码文件，不依赖渲染帧", async () => {
    await seed();
    // 在当前独立窗口原生创建后台标签。只接受返回的目标，防止误操作另一个设置页。
    const existing = new Set(browser.targets());
    const url = page.url();
    const id = await page.evaluate(async (url) => {
      const origin = await chrome.tabs.getCurrent();
      const tab = await chrome.tabs.create({ active: false, windowId: origin.windowId, url });
      return tab.id;
    }, url);
    const target = await browser.waitForTarget((target) =>
      !existing.has(target) && target.type() === "page" && target.url() === url,
    { timeout: 15000 });
    const hidden = await target.page();
    hidden.on("pageerror", (failure) => report.pageErrors.push(failure.message));
    try {
      await until(() => hidden.evaluate(async (id) => {
        const tab = await chrome.tabs.getCurrent();
        return tab.id === id && !tab.active && document.hidden && !document.hasFocus() &&
          document.querySelector("main")?.dataset.settingsReady === "true" &&
          document.querySelector("#cursor-enabled")?.checked;
      }, id), "设置页未在后台就绪");
      await hidden.evaluate(() => {
        Image.prototype.decode = () => new Promise(() => {});
      });
      const icon = path.fromFileUrl(new URL("../../../icons/icon16.png", import.meta.url));
      await (await hidden.$("#cursor-file")).uploadFile(icon);
      await until(
        () => hidden.evaluate(() =>
          !document.querySelector("#save-settings").disabled &&
          document.querySelector("#cursor-preview").complete
        ),
        "后台上传未成为草稿",
      );
      assert(await hidden.evaluate(async ({ previous, id }) => {
        const node = document.querySelector("#cursor-preview");
        const tab = await chrome.tabs.getCurrent();
        return tab.id === id && !tab.active && document.hidden && !document.hasFocus() &&
          node.src !== previous && !node.hidden && node.naturalWidth === 16 &&
          node.naturalHeight === 16 && !document.querySelector("#cursor-file-error").textContent;
      }, { previous: dataUrl, id }), "后台上传误判为坏图或未展示");
    } finally {
      await hidden.close();
      await until(() => hidden.isClosed(), "后台设置页未关闭");
    }
  });

  await check("解码返回的尺寸不符时保留原预览并释放位图", async () => {
    await startCursorRace();
    const draft = await chooseHeld(12);
    await releaseDecode(draft);
    await page.evaluate(() => globalThis.__cursorRace.mismatch = true);
    const wrongSize = await chooseHeld(15);
    await releaseDecode(wrongSize);
    await assertDraft(draft, false, "cursorFileInvalid");
    assert((await currentCursor()).id === originalId && await oldAsset() === dataUrl,
      "尺寸不符时改写了本机指针");
  });

  await check("解码期间手动关闭指针，新图片仍可保存但不能自动重新启用", async () => {
    await startCursorRace();
    const next = await chooseHeld(17);
    await page.$eval("#cursor-enabled", (element) => element.click());
    await releaseDecode(next);
    assert(await page.evaluate((url) =>
      document.querySelector("#cursor-preview").src === url &&
      !document.querySelector("#cursor-enabled").checked &&
      !document.querySelector("#save-settings").disabled, next), "解码覆盖了手动关闭或图片预览");
    await save();
    const current = await currentCursor();
    assert(!current.cursor.enabled && current.value === next && current.cursor.hotspotX === 7,
      "保存时丢失了图片、手动关闭或热点位置");
    assert(await oldAsset() === dataUrl, "旧指针丢失");
  });

  await check("新图先完成，旧解码迟到及保存中换图均不能改写本次快照", async () => {
    await startCursorRace();
    const first = await chooseHeld(15);
    const last = await chooseHeld(16);
    await releaseDecode(last);
    await releaseDecode(first);
    await assertDraft(last, false);
    await page.evaluate(() => {
      const repository = globalThis.BrowserToolboxSettingsRepositoryInstance;
      const read = repository.readLocalAsset.bind(repository);
      repository.readLocalAsset = async (id) => {
        repository.readLocalAsset = read;
        await new Promise((resolve) => globalThis.__cursorRace.resume = resolve);
        return await read(id);
      };
      document.querySelector("#save-settings").click();
    });
    await until(
      () => page.evaluate(() => Boolean(globalThis.__cursorRace.resume)),
      "未进入资源键检查",
    );
    const ignored = await page.evaluate(() => {
      const original = FileReader.prototype.readAsDataURL;
      let reads = 0;
      FileReader.prototype.readAsDataURL = function (file) {
        reads++;
        return original.call(this, file);
      };
      try {
        globalThis.__cursorRace.choose(17);
        document.querySelector("#reset-cursor").dispatchEvent(new MouseEvent("click"));
        return reads === 0 && !document.querySelector("#cursor-file").value &&
          document.querySelector("#cursor-enabled").checked;
      } finally {
        FileReader.prototype.readAsDataURL = original;
        globalThis.__cursorRace.resume();
      }
    });
    await until(
      () => page.evaluate(() => !document.querySelector(".browser-toolbox-main").hasAttribute("inert")),
      "保存未释放",
    );
    assert(ignored, "保存中接收了迟到的换图或重置");
    const current = await currentCursor();
    assert(current.id !== originalId && current.value === last, "保存绑定了错误的图片");
    assert(current.cursor.hotspotX === 7 && await oldAsset() === dataUrl, "其他设置或旧指针丢失");
    assert(await page.evaluate((url) =>
      document.querySelector("#cursor-preview").src === url &&
      !document.querySelector("#dirty-status").textContent &&
      !document.querySelector("#settings-error").textContent, last), "保存后的预览或状态错误");
  });

  await check("指针上传按类型报错，保留原值和未保存的静态图片", async () => {
    await seed();
    const translated = await page.evaluate(() => {
      const keys = [
        "cursorFileHelp", "cursorFileType", "cursorFileSize", "cursorFileDimensions",
        "cursorFileAnimated", "cursorFileInvalid", "cursorFileRead",
      ];
      return ["zh_CN", "zh_TW", "en", "es", "ja"].every((language) => {
        const messages = BrowserToolboxI18n.pageMessages("cursorFile", language);
        return keys.every((key) => messages[key]?.trim() && messages[key] !== key) &&
          messages.cursorFileHelp.includes("256 KiB") && messages.cursorFileHelp.includes("128×128");
      });
    });
    assert(translated, "五语上传限制或错误提示缺失");
    // 两帧合成 APNG，与静态 PNG 使用相同的 MIME 类型。
    const animated =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEACgAAWn8w0AAAAA1JREFUeJxjYGBg+A8AAQQBAF/lw0sAAAAaZmNUTAAAAAEAAAABAAAAAQAAAAAAAAAAAAEACgAAwQzaBAAAABFmZEFUAAAAAnicY/jPwPAfAAUAAf+alZNkAAAAAElFTkSuQmCC";
    const select = async (kind) => {
      return await page.evaluate(({ kind, animated }) => {
        const input = document.querySelector("#cursor-file");
        const canvas = document.createElement("canvas");
        canvas.width = kind === "wide" ? 129 : 128;
        canvas.height = kind === "tall" ? 129 : 128;
        let url = canvas.toDataURL();
        const encoded = kind === "animated" ? animated : url.split(",")[1];
        let bytes = Uint8Array.from(atob(encoded), (value) => value.charCodeAt(0));
        if (["boundary", "fcTL", "fdAT", "acTL", "trailing"].includes(kind)) {
          // 在合法静态图中插入有正确 CRC 的块。普通附属块中的动画标记不能误判。
          const boundary = kind === "boundary";
          const length = boundary ? 256 * 1024 - bytes.length - 12 : 8;
          const chunk = new Uint8Array(length + 12);
          const view = new DataView(chunk.buffer);
          view.setUint32(0, length);
          const type = boundary ? "btBx" : kind === "trailing" ? "acTL" : kind;
          chunk.set(new TextEncoder().encode(type), 4);
          if (boundary) chunk.set(new TextEncoder().encode("acTLfcTLfdAT"), 8);
          let crc = 0xffffffff;
          for (const byte of chunk.subarray(4, -4)) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
          }
          view.setUint32(length + 8, crc ^ 0xffffffff);
          const offset = kind === "trailing" ? bytes.length : bytes.length - 12;
          const combined = new Uint8Array(bytes.length + chunk.length);
          combined.set(bytes.subarray(0, offset));
          combined.set(chunk, offset);
          combined.set(bytes.subarray(offset), offset + chunk.length);
          bytes = combined;
          if (boundary) {
            let binary = "";
            for (let i = 0; i < bytes.length; i += 8192) {
              binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
            }
            url = "data:image/png;base64," + btoa(binary);
          }
        }
        if (kind === "size") bytes = new Uint8Array(256 * 1024 + 1);
        if (kind === "invalid") bytes = bytes.slice(0, 24);
        // 保留合法头、尾与 CRC，删除像素数据，必须由解码器拒绝。
        if (kind === "empty") bytes = new Uint8Array([...bytes.slice(0, 33), ...bytes.slice(-12)]);
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], "private-pointer.png", {
          type: kind === "type" ? "image/jpeg" : "image/png",
        }));
        input.files = transfer.files;
        const read = FileReader.prototype.readAsDataURL;
        try {
          if (kind === "read") {
            FileReader.prototype.readAsDataURL = () => {
              throw new Error("private-pointer.png");
            };
          }
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        } finally {
          FileReader.prototype.readAsDataURL = read;
        }
        return url;
      }, { kind, animated });
    };
    const rejectFile = async (kind, key, expected) => {
      await select(kind);
      await until(
        () => page.$eval("#cursor-file-error", (node) => Boolean(node.textContent)),
        "未提示上传失败",
      );
      const preserved = await page.evaluate(({ key, expected }) =>
        document.querySelector("#cursor-file-error").textContent === BrowserToolboxI18n.message(key) &&
        !document.querySelector("#cursor-file").value &&
        !document.body.textContent.includes("private-pointer.png") &&
        document.querySelector("#cursor-enabled").checked &&
        document.querySelector("#cursor-preview").src === expected &&
        !document.querySelector("#cursor-preview").hidden, { key, expected });
      assert(preserved, "上传失败后提示、隐私或预览异常：" + key);
    };
    await rejectFile("type", "cursorFileType", dataUrl);
    assert(await page.$eval("#save-settings", (node) => node.disabled), "失败选择弄脏了草稿");
    const expected = await select("valid");
    await until(
      () => page.$eval("#cursor-preview", (node, url) => node.src === url, expected),
      "未接受 128×128 静态 PNG",
    );
    await rejectFile("size", "cursorFileSize", expected);
    await rejectFile("wide", "cursorFileDimensions", expected);
    await rejectFile("tall", "cursorFileDimensions", expected);
    await rejectFile("animated", "cursorFileAnimated", expected);
    for (const chunk of ["acTL", "fcTL", "fdAT"]) {
      await rejectFile(chunk, "cursorFileAnimated", expected);
    }
    await rejectFile("trailing", "cursorFileInvalid", expected);
    await rejectFile("invalid", "cursorFileInvalid", expected);
    await rejectFile("empty", "cursorFileInvalid", expected);
    await rejectFile("read", "cursorFileRead", expected);
    assert((await currentCursor()).id === originalId, "选择图片提前写入设置");
    await save();
    assert((await currentCursor()).value === expected, "上传失败吞掉待保存图片");
    assert(await oldAsset() === dataUrl, "原始图片被修改或清理");
    const boundary = await select("boundary");
    assert(atob(boundary.split(",")[1]).length === 256 * 1024, "边界样本长度错误");
    await until(
      () => page.$eval("#cursor-preview", (node, url) => node.src === url, boundary),
      "恰好 256 KiB 的静态 PNG 被误拒",
    );
    await save();
    assert((await currentCursor()).value === boundary, "边界图片保存不完整");
    assert(await oldAsset() === dataUrl, "边界图片保存清理了旧资源");
  });

  await check("后台提交成功但页面丢失响应时保留新指针", async () => {
    await seed();
    await page.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      globalThis.__syntheticLostAck = false;
      chrome.runtime.sendMessage = async (...args) => {
        const result = await original(...args);
        if (
          !globalThis.__syntheticLostAck && args[0]?.handler === "browserToolbox.configuration" &&
          args[0]?.action === "commit" && result?.ok
        ) {
          globalThis.__syntheticLostAck = true;
          throw new Error("合成：提交成功后响应丢失");
        }
        return result;
      };
    });
    await uploadPointer();
    await save();
    assert(await page.evaluate(() => globalThis.__syntheticLostAck), "未注入提交后的响应丢失");
    const current = await currentCursor();
    assert(current.id && current.id !== originalId, "后台未实际提交新指针");
    assert(current.value === dataUrl, "已提交的新指针资源被错误删除");
    assert(await oldAsset() === dataUrl, "旧指针资源被错误删除");
  });

  await check("保存后另一页面重新引用旧指针时保留原资源", async () => {
    await seed();
    let intervened = false;
    await page.exposeFunction("__syntheticConcurrentReference", async () => {
      intervened = true;
      assert(await restoreOriginalFromOther() === originalId, "并发页面未引用旧资源");
    });
    const hooked = await page.evaluate((id) => {
      const area = chrome.storage.local;
      const remove = area.remove.bind(area);
      area.remove = async (keys) => {
        if ((Array.isArray(keys) ? keys : [keys]).includes(id)) {
          await globalThis.__syntheticConcurrentReference();
        }
        return await remove(keys);
      };
      return area.remove !== remove;
    }, originalId);
    assert(hooked, "不能建立合成删除屏障");
    await uploadPointer();
    await save();
    if (!intervened) assert(await restoreOriginalFromOther() === originalId, "无法再次引用旧资源");
    const current = await currentCursor();
    report.concurrentBarrierTriggered = intervened;
    assert(current.id === originalId, "当前配置未引用原指针");
    assert(
      current.value === dataUrl && await oldAsset() === dataUrl,
      "另一个页面正在使用的旧指针被删除",
    );
  });

  await check("禁用指针后保留原始图片", async () => {
    await seed();
    await page.$eval("#reset-cursor", (element) => element.click());
    await save();
    const current = await currentCursor();
    assert(current.id === null && !current.cursor.enabled, "指针未禁用");
    assert(await oldAsset() === dataUrl, "禁用后旧资源被删除");
  });

  await check("恢复默认设置后保留原始图片", async () => {
    await seed();
    await page.evaluate(() =>
      globalThis.confirm = (text) => {
        globalThis.__syntheticRestorePrompt = text;
        return true;
      }
    );
    await page.$eval("#restore-defaults", (element) => element.click());
    await until(
      () =>
        page.evaluate(() =>
          !document.querySelector(".browser-toolbox-main").hasAttribute("inert") &&
          Boolean(document.querySelector("#save-status").textContent)
        ),
      "恢复默认未完成",
    );
    const current = await currentCursor();
    assert(current.id === null && !current.cursor.enabled, "默认设置未禁用指针");
    assert(await oldAsset() === dataUrl, "恢复默认后旧资源被删除");
    assert(
      await page.evaluate(() => globalThis.__syntheticRestorePrompt.includes("旧指针图片仍会保留")),
      "恢复默认确认缺少资源保留说明",
    );
  });

  await check("导入设置后保留图片和导入前备份", async () => {
    await seed();
    const payload = await page.evaluate(() =>
      globalThis.BrowserToolboxSettingsMigrations.createExportPayload(
        structuredClone(globalThis.BrowserToolboxSettingsSchema.DEFAULT_SETTINGS),
      )
    );
    const file = path.join(temporary, "synthetic-settings.json");
    await Deno.writeTextFile(file, JSON.stringify(payload));
    await (await page.$("#import-settings")).uploadFile(file);
    await page.waitForFunction(() => document.querySelector("#import-preview-dialog")?.open, {
      polling: 50,
    });
    await page.$eval("#import-preview-confirm", (element) => element.click());
    await until(() =>
      page.evaluate(() =>
        !document.querySelector("#import-preview-dialog")?.open &&
        !document.querySelector(".browser-toolbox-main").hasAttribute("inert")
      ), "导入未完成");
    const current = await currentCursor();
    assert(current.id === null && !current.cursor.enabled, "导入未禁用本机指针");
    assert(await oldAsset() === dataUrl, "导入后旧资源被删除");
    const backups = await page.evaluate(() =>
      globalThis.BrowserToolboxConfigurationClientInstance.request("list-import-backups")
    );
    assert(backups.some((item) => item.cursorAssetPresent), "导入前图片备份缺失");
  });

  await check("备份图片进入草稿并经原保存队列恢复", async () => {
    const key = await createPointerBackup();
    assert(
      await page.$eval("#import-backup-use-cursor", (element) => !element.disabled),
      "无法选择备份图片",
    );
    const expectedHud = await page.$eval("#global-show-hud", (element) => {
      element.checked = !element.checked;
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return element.checked;
    });
    const before = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    await page.$eval("#import-backup-use-cursor", (element) => element.click());
    await until(
      () =>
        page.evaluate(() =>
          Boolean(document.querySelector("#dirty-status").textContent) &&
          !document.querySelector('[data-panel="appearance"]').hidden &&
          !document.querySelector(".browser-toolbox-main").hasAttribute("inert")
        ),
      "备份图片未进入草稿",
    );
    assert(
      await page.$eval('[data-panel="appearance"]', (element) => !element.hidden),
      "未显示指针草稿",
    );
    const after = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    assert(JSON.stringify(before) === JSON.stringify(after), "备份图片放入草稿时写入存储");
    assert((await currentCursor()).id === null, "保存前已启用备份图片");
    await save();
    const current = await currentCursor();
    assert(
      current.id && current.id !== originalId && current.value === dataUrl,
      "备份图片未通过原保存流程恢复",
    );
    const savedHud = await worker.evaluate(async () =>
      (await BrowserToolboxConfigurationWriterInstance.read()).toolboxSource.value.general.showHud
    );
    assert(savedHud === expectedHud, "复用备份图片丢失其他未保存设置");
    assert(await oldAsset() === dataUrl, "原图片被修改或删除");
    assert(
      await page.evaluate(
        async (key) => Object.hasOwn(await chrome.storage.local.get(key), key),
        key,
      ),
      "原备份被删除",
    );
  });

  await check("损坏的备份图片不能放入草稿，原数据保留", async () => {
    const truncated = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const key = await createPointerBackup(truncated);
    const before = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    assert(
      await page.$eval("#import-backup-use-cursor", (element) => !element.disabled),
      "损坏备份图片入口未开放",
    );
    await page.$eval("#import-backup-use-cursor", (element) => element.click());
    const expected = await page.evaluate(() =>
      BrowserToolboxI18n.message("importBackupCursorUseInvalid")
    );
    try {
      await until(
        () =>
          page.$eval(
            "#import-backup-status",
            (element, expected) => element.textContent === expected,
            expected,
          ),
        "无效图片未返回提示",
      );
    } catch (failure) {
      const state = await page.evaluate(() => ({
        status: document.querySelector("#import-backup-status")?.textContent,
        disabled: document.querySelector("#import-backup-use-cursor")?.disabled,
        inert: document.querySelector(".browser-toolbox-main")?.hasAttribute("inert"),
        dirty: document.querySelector("#dirty-status")?.textContent,
      }));
      throw new Error(`${failure.message}: ${JSON.stringify(state)}`);
    }
    assert(
      !await page.$eval("#dirty-status", (element) => Boolean(element.textContent)),
      "无效备份图片改变了草稿",
    );
    assert((await currentCursor()).id === null, "无效图片改变了配置");
    const after = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    assert(JSON.stringify(before) === JSON.stringify(after), "无效备份图片改变了存储");
    assert(await oldAsset() === truncated, "无效图片原始值丢失");
    assert(Object.hasOwn(after.local, key), "无效图片的备份丢失");
  });

  await check("等待备份图片期间切换分区，不抢回用户导航", async () => {
    await createPointerBackup();
    const before = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    await page.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (...args) => {
        const result = await original(...args);
        if (
          args[0]?.handler === "browserToolbox.configuration" &&
          args[0]?.action === "export-import-cursor"
        ) {
          globalThis.__syntheticBackupReady = true;
          await new Promise((resolve) => globalThis.__releaseSyntheticBackup = resolve);
        }
        return result;
      };
    });
    await page.$eval("#import-backup-use-cursor", (element) => element.click());
    await until(
      () => page.evaluate(() => Boolean(globalThis.__syntheticBackupReady)),
      "备份读取屏障未建立",
    );
    await page.$eval('button[data-section="privacy"]', (element) => element.click());
    await page.evaluate(() => globalThis.__releaseSyntheticBackup());
    await until(
      () =>
        page.evaluate(() =>
          !document.querySelector(".browser-toolbox-main").hasAttribute("inert") &&
          Boolean(document.querySelector("#dirty-status").textContent)
        ),
      "备份图片草稿未完成",
    );
    assert(
      await page.$eval('[data-panel="privacy"]', (element) => !element.hidden),
      "异步完成后抢回用户导航",
    );
    assert((await currentCursor()).id === null, "保存前配置已改变");
    const after = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    assert(JSON.stringify(before) === JSON.stringify(after), "导航期间生成草稿修改了存储");
  });

  await check("读取备份图片无响应时恢复界面且不更改存储", async () => {
    await createPointerBackup();
    const before = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    await page.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (...args) => {
        if (
          args[0]?.handler === "browserToolbox.configuration" &&
          args[0]?.action === "export-import-cursor"
        ) return new Promise(() => {});
        return original(...args);
      };
    });
    await page.$eval("#import-backup-use-cursor", (element) => element.click());
    const expected = await page.evaluate(() =>
      BrowserToolboxI18n.message("importBackupCursorUseFailed")
    );
    await until(
      () =>
        page.$eval(
          "#import-backup-status",
          (element, expected) => element.textContent === expected,
          expected,
        ),
      "读取超时未提示",
    );
    assert(
      !await page.$eval(".browser-toolbox-main", (element) => element.hasAttribute("inert")),
      "超时后界面仍被锁住",
    );
    assert(
      !await page.$eval("#dirty-status", (element) => Boolean(element.textContent)),
      "超时错误生成草稿",
    );
    const after = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    assert(JSON.stringify(before) === JSON.stringify(after), "超时读取改变了存储");
  });

  await check("备份图片解码无响应时恢复界面并保留备份", async () => {
    const key = await createPointerBackup();
    const before = await page.evaluate(() => chrome.storage.local.get(null));
    await page.evaluate(() => Image.prototype.decode = () => new Promise(() => {}));
    await page.$eval("#import-backup-use-cursor", (element) => element.click());
    const expected = await page.evaluate(() =>
      BrowserToolboxI18n.message("importBackupCursorUseInvalid")
    );
    await until(
      () =>
        page.$eval(
          "#import-backup-status",
          (element, expected) => element.textContent === expected,
          expected,
        ),
      "解码超时未提示",
    );
    assert(
      !await page.$eval(".browser-toolbox-main", (element) => element.hasAttribute("inert")),
      "解码超时后界面仍被锁住",
    );
    assert(
      !await page.$eval("#dirty-status", (element) => Boolean(element.textContent)),
      "解码超时错误生成草稿",
    );
    const after = await page.evaluate(() => chrome.storage.local.get(null));
    assert(
      JSON.stringify(before) === JSON.stringify(after) && Object.hasOwn(after, key),
      "解码超时改变或删除备份",
    );
  });

  await check("无图片的备份不能启用图片草稿入口", async () => {
    await seed();
    await page.$eval("#reset-cursor", (element) => element.click());
    await save();
    const previous = await page.evaluate(() =>
      BrowserToolboxConfigurationClientInstance.request("list-import-backups")
    );
    const payload = await page.evaluate(() =>
      BrowserToolboxSettingsMigrations.createExportPayload(
        structuredClone(BrowserToolboxSettingsSchema.DEFAULT_SETTINGS),
      )
    );
    const file = path.join(temporary, "synthetic-no-pointer.json");
    await Deno.writeTextFile(file, JSON.stringify(payload));
    await (await page.$("#import-settings")).uploadFile(file);
    await page.waitForFunction(() => document.querySelector("#import-preview-dialog")?.open, {
      polling: 50,
    });
    await page.$eval("#import-preview-confirm", (element) => element.click());
    await until(() =>
      page.evaluate(() =>
        !document.querySelector("#import-preview-dialog")?.open &&
        !document.querySelector(".browser-toolbox-main").hasAttribute("inert")
      ), "无图片备份导入未完成");
    const backups = await page.evaluate(() =>
      BrowserToolboxConfigurationClientInstance.request("list-import-backups")
    );
    const backup = backups.find((item) => !previous.some((old) => old.key === item.key));
    assert(backup?.status === "valid" && !backup.cursorAssetPresent, "备份不应包含指针图片");
    await until(
      () => page.$eval("#import-backup-refresh", (element) => !element.disabled),
      "备份列表仍在刷新",
    );
    await page.$eval("#import-backup-refresh", (element) => element.click());
    await until(
      () =>
        page.evaluate((key) =>
          !document.querySelector("#import-backup-refresh").disabled &&
          [...document.querySelector("#import-backup-select").options].some((option) =>
            option.value === key
          ), backup.key),
      "无图片备份未列出",
    );
    await page.$eval("#import-backup-select", (element, key) => {
      element.value = key;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, backup.key);
    assert(
      await page.$eval("#import-backup-use-cursor", (element) => element.disabled),
      "没有图片时仍能生成图片草稿",
    );
    assert(await oldAsset() === dataUrl, "旧资源未保留");
  });

  await check("设置校验失败时不先写入新的指针图片", async () => {
    await seed();
    await page.evaluate(() => {
      const area = chrome.storage.local;
      const set = area.set.bind(area);
      globalThis.__syntheticCursorWrites = 0;
      area.set = async (items) => {
        if (Object.keys(items).some((key) => key.startsWith("browserToolboxCursor-"))) {
          globalThis.__syntheticCursorWrites++;
        }
        return await set(items);
      };
    });
    await uploadPointer();
    await page.$eval("#cursor-hotspot-x", (element) => {
      element.value = "200";
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await save();
    assert(
      await page.$eval("#settings-error", (element) => Boolean(element.textContent)),
      "无效热点未被拒绝",
    );
    assert(
      await page.evaluate(() => globalThis.__syntheticCursorWrites) === 0,
      "无效配置仍先写入指针资源",
    );
    assert(await oldAsset() === dataUrl, "无效保存改变了已有资源");
  });

  await check("资源写入后配置请求失败时保留两份图片", async () => {
    await seed();
    await page.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (...args) => {
        if (args[0]?.handler === "browserToolbox.configuration" && args[0]?.action === "commit") {
          throw new Error("合成：请求未发送");
        }
        return await original(...args);
      };
    });
    const before = await page.evaluate(() => chrome.storage.local.getKeys());
    await uploadPointer();
    await save();
    const retained = await page.evaluate(async (before) => {
      const keys = (await chrome.storage.local.getKeys()).filter((key) =>
        key.startsWith("browserToolboxCursor-") && !before.includes(key)
      );
      const values = await chrome.storage.local.get(keys);
      return keys.map((key) => values[key]);
    }, before);
    const current = await currentCursor();
    assert(current.id === originalId && current.value === dataUrl, "失败时原配置或原图片被改动");
    assert(retained.length === 1 && retained[0] === dataUrl, "失败后新资源未保留");
    assert(
      await page.$eval("#dirty-status", (element) => Boolean(element.textContent)),
      "失败后草稿丢失",
    );
  });

  await check("已存在相同资源键时拒绝覆盖原值", async () => {
    await seed();
    const uuid = "11111111-1111-4111-8111-111111111111";
    const key = `browserToolboxCursor-${uuid}`;
    await page.evaluate(async ({ key, uuid }) => {
      await chrome.storage.local.set({ [key]: "synthetic-existing-value" });
      Object.defineProperty(globalThis.crypto, "randomUUID", {
        value: () => uuid,
        configurable: true,
      });
    }, { key, uuid });
    await uploadPointer();
    await save();
    const stored = await page.evaluate(
      async (key) => (await chrome.storage.local.get(key))[key],
      key,
    );
    assert(stored === "synthetic-existing-value", "已存在资源被覆盖");
    assert((await currentCursor()).id === originalId, "碰撞后仍写入配置");
    assert(
      await page.$eval("#settings-error", (element) => Boolean(element.textContent)),
      "未提示资源冲突",
    );
  });

  await check("本机空间不足时保留旧数据并提示", async () => {
    await seed();
    await page.evaluate(() => {
      const area = chrome.storage.local;
      const set = area.set.bind(area);
      area.set = async (items) => {
        if (Object.keys(items).some((key) => key.startsWith("browserToolboxCursor-"))) {
          throw new Error("QUOTA_BYTES quota exceeded");
        }
        return await set(items);
      };
    });
    await uploadPointer();
    await save();
    const expected = await page.evaluate(() =>
      BrowserToolboxI18n.message("configurationLocalQuota")
    );
    assert(
      await page.$eval("#settings-error", (element) => element.textContent) === expected,
      "缺少空间不足提示",
    );
    const current = await currentCursor();
    assert(current.id === originalId && current.value === dataUrl, "空间不足时旧配置或图片改变");
  });

  await check("本机图片分页、查看及导出已查看的快照", async () => {
    await seed();
    await page.evaluate(async (asset) => {
      const items = {};
      for (let index = 0; index < 105; index++) {
        items[`browserToolboxCursor-${String(index).padStart(8, "0")}`] = asset;
      }
      items.syntheticUnrelated = "synthetic-private";
      await chrome.storage.local.set(items);
    }, dataUrl);
    const before = await page.evaluate(() => chrome.storage.local.get(null));
    const listed = await page.evaluate(() =>
      BrowserToolboxConfigurationClientInstance.request("list-local-cursors")
    );
    assert(listed.keys.length === 100 && listed.next, "首页未限制和分页");
    assert(!JSON.stringify(listed).includes("synthetic-private"), "列表泄露无关存储内容");
    const dirty = await page.$eval("#dirty-status", (element) => element.textContent);
    await page.$eval("#local-cursor-refresh", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-select", (element) => element.options.length === 100),
      "图片首页未加载",
    );
    assert(await page.$eval("#local-cursor-more", (element) => !element.hidden), "缺少下一页入口");
    await page.$eval("#local-cursor-more", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-select", (element) => element.options.length > 100),
      "未加载后续图片",
    );
    await page.$eval("#local-cursor-select", (element, id) => {
      element.value = id;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, originalId);
    await page.$eval("#local-cursor-view", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-export", (element) => !element.disabled),
      "图片未完成查看",
    );
    assert(
      await page.$eval(
        "#local-cursor-preview",
        (element) => !element.hidden && element.naturalWidth === 1,
      ),
      "图片未正确解码显示",
    );
    assert(
      dirty === await page.$eval("#dirty-status", (element) => element.textContent),
      "图片查看误改了设置草稿",
    );
    const after = await page.evaluate(() => chrome.storage.local.get(null));
    assert(JSON.stringify(before) === JSON.stringify(after), "读取图片改写了本机存储");
    await page.evaluate(
      (id) => chrome.storage.local.set({ [id]: "data:image/png;base64,AAAA" }),
      originalId,
    );
    const directory = path.join(temporary, "preview-download");
    await Deno.mkdir(directory);
    const session = await page.target().createCDPSession();
    await session.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
    await page.$eval("#local-cursor-export", (element) => element.click());
    const file = path.join(directory, "browser-toolbox-local-pointer.png");
    await until(async () => {
      try {
        return (await Deno.stat(file)).isFile;
      } catch (_) {
        return false;
      }
    }, "图片文件未下载");
    const bytes = await Deno.readFile(file);
    assert(btoa(String.fromCharCode(...bytes)) === png, "导出的不是刚查看的图片");
    await session.detach();
    await page.evaluate(({ id, asset }) => chrome.storage.local.set({ [id]: asset }), {
      id: originalId,
      asset: dataUrl,
    });
  });

  await check("无法解码的图片保留并导出原始字节", async () => {
    await seed();
    const key = "browserToolboxCursor-zzzzzzzz";
    const truncated = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    await page.evaluate(({ key, truncated }) =>
      chrome.storage.local.set({
        [key]: `data:image/png;base64,${truncated}`,
      }), { key, truncated });
    await page.$eval("#local-cursor-refresh", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-select", (element) => element.options.length === 100),
      "损坏图片首页未加载",
    );
    await page.$eval("#local-cursor-more", (element) => element.click());
    await until(
      () =>
        page.$eval(
          "#local-cursor-select",
          (element, key) => [...element.options].some((option) => option.value === key),
          key,
        ),
      "损坏图片未列出",
    );
    await page.$eval("#local-cursor-select", (element, key) => {
      element.value = key;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, key);
    await page.$eval("#local-cursor-view", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-export", (element) => !element.disabled),
      "损坏图片未提供原始导出",
    );
    assert(
      await page.$eval("#local-cursor-preview", (element) => element.hidden),
      "损坏图片被误当作可预览",
    );
    assert(
      await page.$eval("#local-cursor-use", (element) => element.disabled),
      "无法解码的图片可以放入设置草稿",
    );
    const expected = await page.evaluate(() =>
      BrowserToolboxI18n.message("localCursorOriginalOnly")
    );
    assert(
      await page.$eval("#local-cursor-status", (element) => element.textContent) === expected,
      "缺少损坏说明",
    );
    const directory = path.join(temporary, "invalid-download");
    await Deno.mkdir(directory);
    const session = await page.target().createCDPSession();
    await session.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
    await page.$eval("#local-cursor-export", (element) => element.click());
    const file = path.join(directory, "browser-toolbox-local-pointer-original.bin");
    await until(async () => {
      try {
        return (await Deno.stat(file)).isFile;
      } catch (_) {
        return false;
      }
    }, "原始字节未下载");
    const bytes = await Deno.readFile(file);
    assert(btoa(String.fromCharCode(...bytes)) === truncated, "原始字节发生变化");
    assert(
      await page.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key) ===
        `data:image/png;base64,${truncated}`,
      "原始记录被改动",
    );
    await session.detach();
  });

  await check("使用已查看图片只修改草稿，保存时使用查看快照", async () => {
    await seed();
    await reviewOriginalCursor();
    assert(
      await page.$eval("#local-cursor-use", (element) => !element.disabled),
      "可预览图片不能放入草稿",
    );
    await page.evaluate(
      (key) => chrome.storage.local.set({ [key]: "data:image/png;base64,AAAA" }),
      originalId,
    );
    const before = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    await page.$eval("#local-cursor-use", (element) => element.click());
    assert(
      await page.$eval("#dirty-status", (element) => Boolean(element.textContent)),
      "未标记未保存草稿",
    );
    assert(await page.$eval("#cursor-enabled", (element) => element.checked), "未启用指针草稿");
    const after = await page.evaluate(async () => ({
      local: await chrome.storage.local.get(null),
      sync: await chrome.storage.sync.get(null),
    }));
    assert(JSON.stringify(before) === JSON.stringify(after), "放入草稿时提前写入存储");
    assert((await currentCursor()).id === originalId, "保存前配置已经变化");
    await save();
    const current = await currentCursor();
    assert(current.id && current.id !== originalId, "保存后没有生成新的本机资源");
    assert(current.value === dataUrl, "保存的不是用户刚查看的快照");
    assert(await oldAsset() === "data:image/png;base64,AAAA", "原图片的后续变化被覆盖");
  });

  await check("放弃图片草稿后保留原配置且不生成资源", async () => {
    await seed();
    await reviewOriginalCursor();
    const before = await page.evaluate(() => chrome.storage.local.get(null));
    await page.$eval("#local-cursor-use", (element) => element.click());
    assert(
      await page.$eval("#dirty-status", (element) => Boolean(element.textContent)),
      "图片草稿未标记",
    );
    await page.$eval("#discard-changes", (element) => element.click());
    await until(
      () => page.$eval("#dirty-status", (element) => !element.textContent),
      "放弃草稿未完成",
    );
    assert(
      JSON.stringify(before) === JSON.stringify(
        await page.evaluate(() => chrome.storage.local.get(null)),
      ),
      "放弃草稿改动了本机存储",
    );
    const current = await currentCursor();
    assert(current.id === originalId && current.value === dataUrl, "放弃草稿后原指针改变");
  });

  await check("复用图片保留其他未保存设置，切换选择会清除旧预览", async () => {
    await seed();
    await page.$eval("#cursor-hotspot-x", (element) => {
      element.value = "7";
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await reviewOriginalCursor();
    await page.$eval("#local-cursor-use", (element) => element.click());
    assert(
      await page.$eval("#cursor-hotspot-x", (element) => element.value) === "7",
      "复用图片改动其他草稿",
    );
    await save();
    const current = await currentCursor();
    assert(current.cursor.hotspotX === 7 && current.value === dataUrl, "保存时丢失其他草稿或图片");
    await page.$eval("#local-cursor-select", (element) => {
      const option = [...element.options].find((item) => item.value !== element.value);
      if (!option) throw new Error("合成测试缺少另一图片");
      element.value = option.value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert(
      await page.$eval("#local-cursor-use", (element) => element.disabled),
      "更换图片后仍能使用旧预览",
    );
  });

  await check("其他顶层页面及子页面不能读取本机图片", async () => {
    await seed();
    const untrusted = await browser.newPage();
    await untrusted.goto(`chrome-extension://${extensionId}/pages/options.html`);
    const actions = ["list-local-cursors", "read-local-cursor"];
    const denied = await untrusted.evaluate(
      async ({ actions, key }) =>
        await Promise.all(actions.map((action) =>
          chrome.runtime.sendMessage({
            handler: "browserToolbox.configuration",
            action,
            input: { key },
          })
        )),
      { actions, key: originalId },
    );
    assert(denied.every((item) => item?.code === "PERMISSION_DENIED"), "其他设置页获得图片访问权");
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.id = "synthetic-cursor-frame";
      frame.src = chrome.runtime.getURL("pages/mouse_options.html");
      document.body.append(frame);
    });
    const frame = await (await page.$("#synthetic-cursor-frame")).contentFrame();
    await frame.waitForSelector("#local-cursor-refresh");
    const frameDenied = await frame.evaluate(
      async ({ actions, key }) =>
        await Promise.all(actions.map((action) =>
          chrome.runtime.sendMessage({
            handler: "browserToolbox.configuration",
            action,
            input: { key },
          })
        )),
      { actions, key: originalId },
    );
    assert(frameDenied.every((item) => item?.code === "PERMISSION_DENIED"), "子页面获得图片访问权");
    // 先确认子帧离开目标树，再关闭两个顶层页，避免跨用例的延迟销毁。
    await page.$eval("#synthetic-cursor-frame", (element) => element.remove());
    await until(() => !page.frames().includes(frame), "合成子页面未卸载");
    await untrusted.close();
    await until(() => untrusted.isClosed(), "其他设置页未关闭");
  });

  await check("图片解码没有返回时限时结束并保留原始导出", async () => {
    await seed();
    await page.$eval("#local-cursor-refresh", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-select", (element) => element.options.length > 0),
      "图片列表未加载",
    );
    if (!await page.$eval("#local-cursor-more", (element) => element.hidden)) {
      await page.$eval("#local-cursor-more", (element) => element.click());
      await until(
        () =>
          page.$eval(
            "#local-cursor-select",
            (element, key) => [...element.options].some((option) => option.value === key),
            originalId,
          ),
        "原图片未列出",
      );
    }
    await page.$eval("#local-cursor-select", (element, key) => {
      element.value = key;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, originalId);
    await page.evaluate(() => {
      Image.prototype.decode = () => new Promise(() => {});
    });
    const started = Date.now();
    await page.$eval("#local-cursor-view", (element) => element.click());
    await until(
      () => page.$eval("#local-cursor-export", (element) => !element.disabled),
      "图片解码超时后未恢复操作",
    );
    assert(Date.now() - started < 10000, "解码等待没有及时结束");
    assert(
      await page.$eval("#local-cursor-preview", (element) => element.hidden),
      "未完成解码却展示成功",
    );
    const expected = await page.evaluate(() =>
      BrowserToolboxI18n.message("localCursorOriginalOnly")
    );
    assert(
      await page.$eval("#local-cursor-status", (element) => element.textContent) === expected,
      "超时未提示原始导出",
    );
    assert(await oldAsset() === dataUrl, "超时改变了本机图片");
  });

  await check("窄屏说明资源保留和清理限制", async () => {
    await seed();
    await page.setViewport({ width: 320, height: 800 });
    const details = await page.evaluate(() => ({
      text: document.querySelector('[data-i18n="cursorRetentionNote"]')?.textContent,
      button: document.querySelector("#reset-cursor")?.textContent,
      width: document.documentElement.scrollWidth,
      viewport: innerWidth,
      overflow: [...document.querySelectorAll("body *")].filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.right > innerWidth + 1;
      }).map((element) => ({
        tag: element.tagName,
        id: element.id,
        className: typeof element.className === "string" ? element.className : "",
        right: Math.round(element.getBoundingClientRect().right),
      })).slice(0, 20),
    }));
    report.narrowLayout = details;
    assert(Boolean(details.text) && Boolean(details.button), "缺少保留或停用说明");
    assert(details.width <= details.viewport, "320px 指针设置横向溢出");
    const widths = await page.evaluate(() => {
      const result = {};
      for (const locale of ["en", "es", "ja", "zh_CN", "zh_TW"]) {
        BrowserToolboxI18n.setLocale(locale);
        BrowserToolboxI18n.apply(document);
        result[locale] = document.documentElement.scrollWidth;
      }
      return result;
    });
    report.narrowLanguageWidths = widths;
    assert(Object.values(widths).every((width) => width <= 320), "部分语言在 320px 横向溢出");
  });

  await check("五种语言备份页面在窄屏不横向溢出", async () => {
    await seed();
    await page.setViewport({ width: 320, height: 800 });
    await page.$eval('button[data-section="backupAbout"]', (element) => element.click());
    const widths = await page.evaluate(() => {
      const result = {};
      for (const locale of ["en", "es", "ja", "zh_CN", "zh_TW"]) {
        BrowserToolboxI18n.setLocale(locale);
        BrowserToolboxI18n.apply(document);
        result[locale] = document.documentElement.scrollWidth;
      }
      return result;
    });
    report.backupNarrowWidths = widths;
    assert(
      Object.values(widths).every((width) => width <= 320),
      "部分语言的备份页在 320px 横向溢出",
    );
  });

  await check("配置冲突期间保存图片草稿时归档冲突观察、保留外部配置和原图片", async () => {
    await seed();
    await page.evaluate(() =>
      chrome.storage.sync.set({ keyMappings: "map synthetic-conflict scrollUp" })
    );
    await until(
      () => worker.evaluate(() => globalThis.BrowserToolboxConfigurationWriterInstance.dirty),
      "未观察到合成配置冲突",
    );
    const conflict = await worker.evaluate(() =>
      globalThis.BrowserToolboxConfigurationWriterInstance.preview()
    );
    assert(conflict.code === "CONFIGURATION_EXTERNAL_CONFLICT", "合成配置冲突未成立");
    const beforeKeys = await page.evaluate(() => chrome.storage.local.getKeys());
    const records = beforeKeys.filter((key) =>
      key.startsWith("browserToolboxKeyboardTransition:m2-observation:")
    );
    assert(records.length > 0, "未保存冲突观察");
    await reviewOriginalCursor();
    await page.$eval("#local-cursor-use", (element) => element.click());
    await save();
    const state = await page.evaluate(async () => ({
      keys: await chrome.storage.local.getKeys(),
      sync: await chrome.storage.sync.get("keyMappings"),
      local: await chrome.storage.local.get(null),
      error: document.querySelector("#settings-error")?.textContent || "",
    }));
    assert(!state.error, `冲突归并保存失败：${state.error}`);
    assert(state.local[originalId] === dataUrl, "冲突归并保存删除或篡改了原始指针图片");
    assert(state.sync.keyMappings === "map synthetic-conflict scrollUp", "未修改的外部键盘配置被覆盖");
    const archived = state.keys.filter((key) =>
      key.startsWith("browserToolboxKeyboardTransition:m2-archive:")
    );
    assert(archived.length >= records.length, "冲突观察未被归档保留");
  });
  if (report.pageErrors.length) throw new Error(`设置页错误：${report.pageErrors.join("; ")}`);
  report.status = report.checks.every((entry) => entry.status === "passed") ? "passed" : "failed";
  if (report.status !== "passed") Deno.exitCode = 1;
} catch (failure) {
  report.status = "failed";
  report.error = failure?.stack || String(failure);
  console.error(report.error);
  Deno.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  if (reportPath) await Deno.writeTextFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  await Deno.remove(temporary, { recursive: true }).catch(() => {});
}
