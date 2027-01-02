#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 使用真实 v9 旧构建和一次性无头配置验证同 ID 升级，不访问用户浏览器或网络。
import * as path from "@std/path";
import { copy } from "@std/fs";
// deno-lint-ignore no-import-prefix no-unversioned-import
import puppeteer from "npm:puppeteer";
import { buildArtifacts, readManifest } from "../../../scripts/release/release_artifacts.js";

if (
  Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")
) {
  throw new Error("升级专项只允许独立无头浏览器，不能连接外部浏览器。");
}
const root = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "../../..");
const executablePath = Deno.env.get("PUPPETEER_EXECUTABLE_PATH") || puppeteer.executablePath();
const temporary = await Deno.makeTempDir({ prefix: "browser-toolbox-smart-upgrade-" });
const legacy = path.join(temporary, "legacy");
const fixedExtension = path.join(temporary, "fixed-extension");
const candidate = Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH") ||
  path.join(temporary, "build", "browser-toolbox");
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
let browser;
let expectedId;

async function run(command, args) {
  const result = await new Deno.Command(command, {
    args,
    cwd: root,
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!result.success) throw new Error(`${command} 准备旧版失败`);
}

async function install(source, version) {
  await Deno.remove(fixedExtension, { recursive: true }).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
  await copy(source, fixedExtension);
  const manifest = await readManifest(fixedExtension);
  manifest.version = version;
  await Deno.writeTextFile(path.join(fixedExtension, "manifest.json"), JSON.stringify(manifest));
}

async function closeBrowser() {
  if (!browser) return;
  const current = browser;
  browser = null;
  const process = current.process();
  assert(process?.pid, "无法确认本次合成浏览器进程");
  const exited = new Promise((resolve) => {
    if (process.exitCode !== null || process.signalCode !== null) resolve();
    else process.once("exit", resolve);
  });
  await current.close();
  let timer;
  try {
    await Promise.race([
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("合成浏览器未完全退出")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function start(source, version, profile) {
  await install(source, version);
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    protocolTimeout: 30000,
    userDataDir: profile,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--enable-unsafe-extension-debugging",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
  });
  const client = await browser.target().createCDPSession();
  let installed;
  try {
    installed = await client.send("Extensions.loadUnpacked", { path: fixedExtension });
  } finally {
    await client.detach();
  }
  assert(!expectedId || installed.id === expectedId, "固定路径升级改变了扩展 ID");
  expectedId = installed.id;
  const target = await browser.waitForTarget((item) =>
    item.type() === "service_worker" &&
    item.url() === `chrome-extension://${installed.id}/background_scripts/main.js`, {
    timeout: 30000,
  });
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${installed.id}/pages/mouse_options.html`);
  await page.waitForFunction(
    () => document.querySelector("main")?.dataset.settingsReady === "true",
    {
      polling: 50,
      timeout: 30000,
    },
  );
  const worker = await target.worker();
  const actualVersion = await worker.evaluate(() => chrome.runtime.getManifest().version);
  assert(actualVersion === version, "旧版或候选版本未正确加载");
  return worker;
}

async function disableExtension() {
  const page = await browser.newPage();
  try {
    await page.goto("chrome://extensions/");
    await page.waitForFunction(
      (id) => {
        const list = document.querySelector("extensions-manager")?.shadowRoot
          ?.querySelector("extensions-item-list");
        const item = [...(list?.shadowRoot?.querySelectorAll("extensions-item") || [])]
          .find((entry) => entry.data?.id === id);
        return item?.shadowRoot?.querySelector("#enableToggle")?.checked === true;
      },
      { polling: 50, timeout: 15000 },
      expectedId,
    );
    await page.evaluate((id) => {
      const list = document.querySelector("extensions-manager").shadowRoot
        .querySelector("extensions-item-list");
      const item = [...list.shadowRoot.querySelectorAll("extensions-item")]
        .find((entry) => entry.data?.id === id);
      item.shadowRoot.querySelector("#enableToggle").click();
    }, expectedId);
    await page.waitForFunction(
      (id) => {
        const list = document.querySelector("extensions-manager")?.shadowRoot
          ?.querySelector("extensions-item-list");
        const item = [...(list?.shadowRoot?.querySelectorAll("extensions-item") || [])]
          .find((entry) => entry.data?.id === id);
        return item?.data?.state === "DISABLED";
      },
      { polling: 50, timeout: 15000 },
      expectedId,
    );
  } finally {
    await page.close();
  }
}

async function seed(worker, scenario) {
  return await worker.evaluate(async (name) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const store = globalThis.BrowserToolboxConfigurationStore;
    const initial = await writer.read();
    if (initial.toolboxSource.value.schemaVersion !== 9) throw new Error("旧版不是 schema 9");
    const toolbox = structuredClone(initial.toolboxSource.value);
    toolbox.general.theme = "cobalt";
    toolbox.mouse.showTrail = false;
    toolbox.tools.contextMenu.enabled = false;
    toolbox.superDrag.bindings = toolbox.superDrag.bindings.filter((item) =>
      item.context !== "SELECTED_TEXT" || item.pattern.join(">") !== "U"
    );
    if (name === "deleted") {
      toolbox.superDrag.bindings = toolbox.superDrag.bindings.filter((item) =>
        item.context !== "SELECTED_TEXT"
      );
    } else {
      toolbox.superDrag.bindings.push({
        id: `synthetic-${name}`,
        enabled: name !== "disabled",
        context: "SELECTED_TEXT",
        pattern: name === "prefix" ? ["U", "R"] : ["U"],
        commandName: "BrowserToolbox.copySelection",
        options: {},
      });
    }
    const saved = await writer.commit({
      toolbox,
      legacyPatch: { keyMappings: "map z scrollDown", smoothScroll: false },
      baseline: { toolbox: initial.toolboxSource.value },
    });
    const local = await chrome.storage.local.get(null);
    if (local[store.KEYS.state]?.phase !== "COMMITTED") throw new Error("旧配置未真实提交");
    return {
      toolbox: saved.toolboxSource.value,
      keyboard: saved.keyboard,
      backup: local[store.KEYS.legacyBackup] ?? null,
      revision: saved.revision,
    };
  }, scenario);
}

async function verify(worker, before, phase) {
  return await worker.evaluate(async ({ before, phase }) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const store = globalThis.BrowserToolboxConfigurationStore;
    const view = await writer.read();
    const preview = await writer.preview();
    const local = await chrome.storage.local.get(null);
    const canonical = (value) =>
      Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
        : value;
    const equal = (left, right) =>
      JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
    const restored = structuredClone(view.toolboxSource.value);
    if (
      restored.schemaVersion !== 12 ||
      !equal(restored.tools.smartSelection, { enabled: true, contextMenu: true })
    ) {
      throw new Error(`${phase} 智能划词默认设置不符`);
    }
    restored.schemaVersion = 9;
    delete restored.tools.smartSelection;
    delete restored.tools.tabFullTextSearch;
    if (!equal(restored, before.toolbox) || !equal(view.keyboard, before.keyboard)) {
      throw new Error(`${phase} 原有设置、绑定或键位改变`);
    }
    if (preview.code || local[store.KEYS.state]?.phase !== "COMMITTED") {
      throw new Error(`${phase} 配置写入器未正常运行`);
    }
    const backup = local[store.KEYS.legacyBackup] ?? null;
    if (before.backup ? !equal(backup, before.backup) : backup?.schemaVersion !== 9) {
      throw new Error(`${phase} 旧版备份缺失或被覆盖`);
    }
    const backupKeys = Object.keys(local).filter((key) =>
      key === store.KEYS.legacyBackup || key === store.KEYS.backup ||
      key.startsWith(store.IMPORT_BACKUP_PREFIX || "browserToolboxConfigurationImportBackup:")
    ).sort();
    return { revision: view.revision, backup, backupKeys };
  }, { before, phase });
}

// 使用发布标签，旧版没有 Markdown。只改变临时副本的版本，触发同 ID 升级。
async function verifyQuotaUpgrade(released, bytes) {
  const profile = path.join(temporary, `quota-${bytes}`);
  const old = await start(released, "0.1.16", profile);
  const original = await old.evaluate(async (target) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const key = "browserToolboxSettings";
    const initial = (await writer.read()).toolboxSource.value;
    const toolbox = structuredClone(initial);
    toolbox.general.language = "zh_CN";
    toolbox.siteRules.push({
      id: "synthetic-notes", pattern: "https://example.test/*", modules: { mouse: false }, notes: "x",
    });
    const first = await writer.commit({ toolbox, baseline: { toolbox: initial } });
    const before = first.toolboxSource.value;
    const padded = structuredClone(before);
    padded.siteRules.at(-1).notes += "x".repeat(target - await chrome.storage.sync.getBytesInUse(key));
    await writer.commit({ toolbox: padded, baseline: { toolbox: before } });
    if (await chrome.storage.sync.getBytesInUse(key) !== target) throw new Error("旧配置大小不符");
    return (await chrome.storage.sync.get(key))[key];
  }, bytes);
  assert(original.schemaVersion === 9, "发布标签未写入 v9 配置");
  await disableExtension();
  await closeBrowser();
  const worker = await start(candidate, "0.1.17", profile);
  const blocked = bytes > 8101;
  const shorten = bytes === 8102;
  const inspect = async (worker) =>
    await worker.evaluate(async (original) => {
      const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
      const keys = globalThis.BrowserToolboxConfigurationStore.KEYS;
      const equal = globalThis.BrowserToolboxValueUtils.equalValues;
      const view = await writer.read();
      const sync = (await chrome.storage.sync.get(keys.toolbox))[keys.toolbox];
      const local = await chrome.storage.local.get([keys.toolbox, keys.legacyBackup]);
      return {
        revision: view.revision,
        quota: view.toolboxSource.upgradeQuota,
        intact: equal(sync, original),
        backup: equal(local[keys.legacyBackup], original),
        bytes: await chrome.storage.sync.getBytesInUse(keys.toolbox),
        saved: (sync || local[keys.toolbox])?.schemaVersion === 12 &&
          equal(sync || local[keys.toolbox], view.toolboxSource.value),
        noteLength: view.toolboxSource.value.siteRules.at(-1).notes.length,
        local: !sync && local[keys.toolbox]?.general.browserSyncEnabled === false,
      };
    }, original);
  const before = await inspect(worker);
  assert(blocked ? before.quota === "item" && before.intact :
    !before.quota && before.bytes === 8192 && before.saved, "升级预检的边界或原值不符");
  const options = async () => (await browser.pages()).find((p) => p.url().endsWith("/mouse_options.html"));
  const page = await options();
  const warning = (page) => page.$eval("#settings-error", (el) => el.textContent.includes("关闭"));
  if (bytes === 8192) {
    await page.waitForFunction(() => {
      const hint = document.querySelector("#settings-error");
      if (
        !hint?.textContent.includes("关闭") ||
        !hint.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      ) return false;
      const bounds = hint.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return false;
      // 只排除被祖先裁掉的提示，滚动区域和当前视口不限制提示的位置。
      for (let ancestor = hint.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        const clip = ancestor.getBoundingClientRect();
        if (
          ["hidden", "clip"].includes(style.overflowX) &&
            (bounds.right <= clip.left || bounds.left >= clip.right) ||
          ["hidden", "clip"].includes(style.overflowY) &&
            (bounds.bottom <= clip.top || bounds.top >= clip.bottom)
        ) return false;
      }
      return true;
    }, { polling: 50, timeout: 10000 });
  }
  assert(await warning(page) === blocked, "升级容量提示与实际状态不符");
  if (shorten) {
    // 只减一字节，恰好容纳 v12。
    await worker.evaluate(async () => {
      const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
      const before = (await writer.read()).toolboxSource.value;
      const toolbox = structuredClone(before);
      toolbox.siteRules.at(-1).notes = toolbox.siteRules.at(-1).notes.slice(1);
      await writer.commit({ toolbox, baseline: { toolbox: before } });
    });
  } else {
    await page.bringToFront();
    await page.$eval("button[data-section='general']", (el) => el.click());
    await page.waitForSelector("#browser-sync-enabled", { visible: true });
    await page.click("#browser-sync-enabled");
    await page.waitForSelector("#save-settings:enabled");
    await page.click("#save-settings");
    await page.waitForFunction(() => document.querySelector("#save-status").textContent === "已保存" ||
      document.querySelector("#settings-error").textContent && !document.querySelector("#save-settings").disabled);
  }
  const after = await inspect(worker);
  assert(after.saved && after.backup && !after.quota &&
    after.noteLength === original.siteRules.at(-1).notes.length - Number(shorten) &&
    (shorten ? after.bytes === 8192 : after.local && !after.bytes), "补救提交或原始备份不符");
  await page.waitForFunction(() => !document.querySelector("#settings-error").textContent);
  if (bytes === 8192) {
    await page.waitForFunction(() => {
      const hint = document.querySelector("#settings-error");
      return document.querySelector("#save-status")?.textContent === "已保存" &&
        hint && !hint.textContent && !hint.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    }, { polling: 50, timeout: 10000 });
  }
  await disableExtension();
  await closeBrowser();
  const restarted = await start(candidate, "0.1.17", profile);
  assert(JSON.stringify(await inspect(restarted)) === JSON.stringify(after) &&
    !await warning(await options()), "重启后重复迁移或残留容量提示");
  await closeBrowser();
  console.log(`通过发布标签升级 ${bytes} 字节，${shorten ? "缩减至 8192 字节" : "关闭同步"}，备份和重启核验通过`);
}

async function verifyRollbackRoundTrip(scenario) {
  const profile = path.join(temporary, `profile-rollback-${scenario}`);
  const old = await start(legacy, "0.1.16", profile);
  await seed(old, "deleted");
  await disableExtension();
  await closeBrowser();
  const current = await start(candidate, "0.1.17", profile);
  await current.evaluate(async () => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const view = await writer.read();
    const toolbox = structuredClone(view.toolboxSource.value);
    if (!toolbox.tools.contextMenu.toolIds.includes("page.markdown")) {
      throw new Error("旧版支持的 Markdown 入口未保留");
    }
    toolbox.tools.smartSelection = { enabled: false, contextMenu: false, futureFlag: "keep" };
    toolbox.tools.tabFullTextSearch = { enabled: false, futureFlag: "keep" };
    toolbox.tools.futureSection = { marker: "keep" };
    await writer.commit({ toolbox, baseline: { toolbox: view.toolboxSource.value } });
    await writer.rollback();
    const local = await chrome.storage.local.get(null);
    const sync = await chrome.storage.sync.get("browserToolboxSettings");
    const store = globalThis.BrowserToolboxConfigurationStore;
    if (sync.browserToolboxSettings?.schemaVersion !== 9 ||
      local[store.KEYS.state]?.afterSnapshot?.toolbox?.schemaVersion !== 9 ||
      !local[store.KEYS.schema9Projection]) throw new Error("兼容投影未完整提交");
  });
  await disableExtension();
  await closeBrowser();
  const downgraded = await start(legacy, "0.1.16", profile);
  await downgraded.evaluate(async (scenario) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const view = await writer.read();
    if (view.toolboxSource.value.schemaVersion !== 9 ||
      !view.toolboxSource.value.tools.contextMenu.toolIds.includes("page.markdown")) {
      throw new Error("0603 旧版无法读取已提交的 Markdown 配置");
    }
    if (scenario !== "unchanged") {
      const toolbox = structuredClone(view.toolboxSource.value);
      toolbox.mouse.showTrail = true;
      if (scenario === "removed-new-field") delete toolbox.tools.futureSection;
      if (scenario === "removed-search") delete toolbox.tools.tabFullTextSearch;
      await writer.commit({
        toolbox,
        legacyPatch: { keyMappings: "map z scrollUp" },
        baseline: { toolbox: view.toolboxSource.value },
      });
    }
  }, scenario);
  await disableExtension();
  await closeBrowser();
  const restored = await start(candidate, "0.1.17", profile);
  await restored.evaluate(async (scenario) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const store = globalThis.BrowserToolboxConfigurationStore;
    const view = await writer.read();
    const preview = await writer.preview();
    const local = await chrome.storage.local.get(null);
    const sync = await chrome.storage.sync.get("browserToolboxSettings");
    const marker = local[store.KEYS.schema9Projection];
    if (["removed-new-field", "removed-search"].includes(scenario)) {
      if (preview.code !== "CONFIGURATION_EXTERNAL_CONFLICT" || !marker ||
        (scenario === "removed-new-field" && sync.browserToolboxSettings?.tools?.futureSection) ||
        (scenario === "removed-search" && sync.browserToolboxSettings?.tools?.tabFullTextSearch) ||
        view.toolboxSource.value.tools.futureSection?.marker !== "keep" ||
        view.toolboxSource.value.tools.tabFullTextSearch?.enabled !== false) {
        throw new Error("旧版删除新版字段时未保护备份及旧版写入");
      }
      return;
    }
    const toolbox = view.toolboxSource.value;
    if (preview.code || toolbox.schemaVersion !== 12 ||
      !toolbox.tools.contextMenu.toolIds.includes("page.markdown") ||
      toolbox.tools.smartSelection?.enabled !== false ||
      toolbox.tools.smartSelection?.contextMenu !== false ||
      toolbox.tools.smartSelection?.futureFlag !== "keep" ||
      toolbox.tools.tabFullTextSearch?.enabled !== false ||
      toolbox.tools.tabFullTextSearch?.futureFlag !== "keep" ||
      toolbox.tools.futureSection?.marker !== "keep" ||
      (scenario === "edited" && (!toolbox.mouse.showTrail || view.keyboard.keyMappings !== "map z scrollUp"))) {
      throw new Error("0603 往返损失旧版修改、新版字段或 Markdown 入口");
    }
    if (scenario === "unchanged" && (sync.browserToolboxSettings?.schemaVersion !== 9 || !marker)) {
      throw new Error("未编辑时兼容回退准备被自动撤销");
    }
    if (scenario === "edited" && (sync.browserToolboxSettings?.schemaVersion !== 12 || marker)) {
      throw new Error("旧版修改后未正常升级或残留兼容标记");
    }
    await writer.commit({ legacyPatch: { scrollStepSize: 83 } });
    const after = await chrome.storage.local.get(store.KEYS.schema9Projection);
    if (after[store.KEYS.schema9Projection]) throw new Error("新版正常保存后残留兼容标记");
    await writer.rollback();
  }, scenario);
  await closeBrowser();
  console.log(`通过真实 0603 回退并再次升级：${scenario}`);
}

// 可选传入上轮实际验收构建；常规门禁仍由仓库内的 v9 与版本化单测运行。
async function verifyActualV10Upgrade(v10) {
  if (!path.isAbsolute(v10)) throw new Error("v10 验收构建路径必须为绝对路径");
  const profile = path.join(temporary, "profile-real-v10");
  const old = await start(v10, "0.1.18", profile);
  const before = await old.evaluate(async () => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const initial = await writer.read();
    if (initial.toolboxSource.value.schemaVersion !== 10) throw new Error("验收构建不是 schema 10");
    const toolbox = structuredClone(initial.toolboxSource.value);
    toolbox.tools.smartSelection = { enabled: false, contextMenu: false, futureFlag: "keep" };
    toolbox.tools.futureSection = { marker: "keep" };
    toolbox.siteRules.push({
      pattern: "https://example.test/*", modules: { smartSelection: false },
    });
    toolbox.superDrag.bindings.push({
      id: "synthetic-v10-user", enabled: false, context: "SELECTED_TEXT", pattern: ["U", "R"],
      commandName: "BrowserToolbox.copySelection", options: {},
    });
    const saved = await writer.commit({
      toolbox,
      legacyPatch: { keyMappings: "map zz scrollDown" },
      baseline: { toolbox: initial.toolboxSource.value },
    });
    return { toolbox: saved.toolboxSource.value, keyboard: saved.keyboard };
  });
  await disableExtension();
  await closeBrowser();
  const next = await start(candidate, "0.1.19", profile);
  const revision = await next.evaluate(async (before) => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const store = globalThis.BrowserToolboxConfigurationStore;
    const view = await writer.read();
    const values = await chrome.storage.local.get(store.KEYS.legacyBackup);
    const canonical = (value) => Array.isArray(value) ? value.map(canonical)
      : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
      : value;
    const equal = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
    const original = structuredClone(view.toolboxSource.value);
    if (original.schemaVersion !== 12 || original.tools.tabFullTextSearch?.enabled !== true) {
      throw new Error("v10 升级后全文搜索默认设置不符");
    }
    original.schemaVersion = 10;
    delete original.tools.tabFullTextSearch;
    if (!equal(original, before.toolbox) || !equal(view.keyboard, before.keyboard) ||
      values[store.KEYS.legacyBackup]?.schemaVersion !== 10 || (await writer.preview()).code) {
      throw new Error("真实 v10 升级改变划词、站点、绑定或备份");
    }
    return view.revision;
  }, before);
  await disableExtension();
  await closeBrowser();
  const restarted = await start(candidate, "0.1.19", profile);
  assert(await restarted.evaluate(async () =>
    (await globalThis.BrowserToolboxConfigurationWriterInstance.read()).revision) === revision,
  "真实 v10 升级后重复读取产生新代次");
  const prepared = await restarted.evaluate(async () => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const store = globalThis.BrowserToolboxConfigurationStore;
    const view = await writer.read();
    const toolbox = structuredClone(view.toolboxSource.value);
    toolbox.siteRules = toolbox.siteRules.filter((rule) => rule.pattern !== "https://example.test/*");
    toolbox.tools.tabFullTextSearch.enabled = false;
    await writer.commit({ toolbox, baseline: { toolbox: view.toolboxSource.value } });
    await writer.rollback();
    return {
      toolbox: (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      marker: (await chrome.storage.local.get(store.KEYS.schema9Projection))[store.KEYS.schema9Projection],
    };
  });
  await disableExtension();
  await closeBrowser();
  const unsupported = await start(v10, "0.1.18", profile);
  const refusal = await unsupported.evaluate(async () => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const store = globalThis.BrowserToolboxConfigurationStore;
    const preview = await writer.preview();
    let commitCode = null;
    try { await writer.commit({ legacyPatch: { scrollStepSize: 83 } }); } catch (failure) {
      commitCode = failure.code;
    }
    return {
      previewCode: preview.code,
      commitCode,
      toolbox: (await chrome.storage.sync.get("browserToolboxSettings")).browserToolboxSettings,
      marker: (await chrome.storage.local.get(store.KEYS.schema9Projection))[store.KEYS.schema9Projection],
    };
  });
  assert(refusal.previewCode === "CONFIGURATION_EXTERNAL_CONFLICT" &&
    refusal.commitCode === "CONFIGURATION_EXTERNAL_CONFLICT" &&
    JSON.stringify(refusal.toolbox) === JSON.stringify(prepared.toolbox) &&
    JSON.stringify(refusal.marker) === JSON.stringify(prepared.marker),
  "未发布的 v10 中间版未安全拒绝新版回退标记");
  await disableExtension();
  await closeBrowser();
  const recovered = await start(candidate, "0.1.19", profile);
  await recovered.evaluate(async () => {
    const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
    const view = await writer.read();
    if ((await writer.preview()).code || view.toolboxSource.value.schemaVersion !== 12 ||
      view.toolboxSource.value.tools.smartSelection?.enabled !== false ||
      view.toolboxSource.value.tools.tabFullTextSearch?.enabled !== false ||
      view.toolboxSource.value.tools.futureSection?.marker !== "keep" ||
      !view.toolboxSource.value.superDrag.bindings.some((binding) => binding.id === "synthetic-v10-user")) {
      throw new Error("中间版安全拒绝后未恢复新版配置");
    }
  });
  await closeBrowser();
  console.log("通过真实 v10 同 ID 升级及不支持降级的安全保护");
}

try {
  await Deno.mkdir(legacy, { recursive: true });
  const archive = path.join(temporary, "baseline.tar");
  await run("git", ["archive", "--format=tar", `--output=${archive}`, "0603cf00"]);
  await run("tar", ["-xf", archive, "-C", legacy]);
  if (!Deno.env.get("BROWSER_TOOLBOX_E2E_EXTENSION_PATH")) {
    await buildArtifacts({ root, output: path.join(temporary, "build") });
  }
  for (const scenario of ["deleted", "custom", "disabled", "prefix"]) {
    const profile = path.join(temporary, `profile-${scenario}`);
    const old = await start(legacy, "0.1.16", profile);
    const before = await seed(old, scenario);
    await disableExtension();
    await closeBrowser();
    const upgraded = await start(candidate, "0.1.17", profile);
    const first = await verify(upgraded, before, "升级后");
    await disableExtension();
    await closeBrowser();
    const restarted = await start(candidate, "0.1.17", profile);
    const second = await verify(restarted, before, "重启后");
    assert(first.revision === second.revision, "重复读取产生了新代次");
    assert(
      JSON.stringify(first.backupKeys) === JSON.stringify(second.backupKeys),
      "重复读取产生了新备份",
    );
    const saved = await restarted.evaluate(async () => {
      const writer = globalThis.BrowserToolboxConfigurationWriterInstance;
      return await writer.commit({ legacyPatch: { scrollStepSize: 83 } });
    });
    assert(
      saved.keyboard.scrollStepSize === 83 && saved.keyboard.keyMappings === "map z scrollDown",
      "升级后无法保存或用户键位改变",
    );
    await closeBrowser();
    console.log(`通过同 ID 升级：${scenario}`);
  }
  for (const scenario of ["unchanged", "edited", "removed-new-field", "removed-search"]) {
    await verifyRollbackRoundTrip(scenario);
  }
  const released = path.join(temporary, "released");
  await Deno.mkdir(released);
  await run("git", ["archive", "--format=tar", `--output=${archive}`, "v0.1.16"]);
  await run("tar", ["-xf", archive, "-C", released]);
  assert((await readManifest(released)).version === "0.1.16", "发布标签版本不符");
  for (const bytes of [8101, 8102, 8192]) await verifyQuotaUpgrade(released, bytes);
  const v10 = Deno.env.get("BROWSER_TOOLBOX_E2E_V10_EXTENSION_PATH");
  if (v10) await verifyActualV10Upgrade(v10);
  console.log("智能划词 v9 同 ID 升级专项通过");
} finally {
  await closeBrowser();
  await Deno.remove(temporary, { recursive: true });
}
