// SPDX-License-Identifier: GPL-3.0-or-later
// 仅在独立无头构建运行。合成字段和存储快照留在页面内，不写入日志。
import { startBrowser } from "./e2e_quick_tools.js";

if (Deno.env.get("BROWSER_TOOLBOX_E2E_HEADLESS") === "false" ||
  Deno.env.get("BROWSER_TOOLBOX_E2E_BROWSER_URL")) {
  throw new Error("仅允许独立无头浏览器");
}
function requireState(condition, label) {
  if (!condition) throw new Error(label);
}

// 首装页可能晚于后台出现，发现目标和确认页面就绪共用十秒。该页留在本轮实例内。
async function waitForOnboarding(browser, root) {
  const exact = root + "onboarding.html";
  const matches = (target) => target.type() === "page" && target.url() === exact;
  let timer;
  try {
    await Promise.race([
      (async () => {
        const target = browser.targets().find(matches) ??
          await browser.waitForTarget(matches, { timeout: 10000 });
        const welcome = await target.page();
        requireState(welcome && welcome.url() === exact, "首装目标与本轮扩展不符");
        await welcome.waitForFunction(() => document.readyState === "complete" &&
          !!document.querySelector("main.browser-toolbox-onboarding .browser-toolbox-onboarding-steps"),
          { polling: 50, timeout: 10000 });
        requireState(browser.targets().filter(matches).length === 1 &&
          await welcome.evaluate((url) => location.href === url &&
            chrome.runtime.getURL("pages/onboarding.html") === url, exact),
          "首装页必须唯一且归属本轮扩展");
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("同扩展首装页未在十秒内就绪")), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// 收尾阶段单独计时。记录失败后继续处理仍属本轮的资源，不能覆盖正文抛出的异常。
const cleanupFailures = [];
async function cleanupStep(name, work) {
  const timeout = new Error("回收超时");
  const deadline = performance.now() + 2000;
  const expired = () => performance.now() >= deadline;
  let timer;
  console.log("收尾开始", name);
  try {
    const result = await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(timeout), 2000);
      }),
      work(expired),
    ]);
    if (expired()) throw timeout;
    console.log("收尾确认", name);
    return result;
  } catch (error) {
    const reason = error === timeout ? "超时"
      : ["ProtocolError", "TargetCloseError", "TimeoutError", "PermissionDenied", "NotCapable",
        "NotFound", "DirectoryNotEmpty", "Busy", "TypeError"].includes(error?.name)
      ? error.name : "未能确认";
    cleanupFailures.push(name);
    console.error("收尾失败", name, reason);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function profileIdentity(directory) {
  const info = await Deno.lstat(directory);
  requireState(
    /^browser-toolbox-quick-tools-profile-.+$/.test(directory.replaceAll("\\", "/").split("/").at(-1)) &&
      info.isDirectory && !info.isSymlink && info.dev != null && info.ino != null,
    "无法确认本轮临时目录",
  );
  return { dev: info.dev, ino: info.ino };
}

async function releaseSession({ browser, process: child, userDataDir }, page, expected, identity) {
  // 在关页前就观察原始句柄。进程退出后即使状态异常，也不再发信号，仍可核对目录归属。
  let exited = false;
  const observedExit = child.status.then((status) => {
    exited = true;
    return status;
  }, () => null);
  if (page) {
    await cleanupStep("关闭本轮设置页", async () => {
      // 保留草稿及离页保护断言。只关闭本轮新建的测试标签，不提交表单或改页面监听器。
      requireState(page.browser() === browser && page.target().type() === "page" &&
        page.url().split(/[?#]/)[0] === expected, "设置页归属不符");
      await page.close({ runBeforeUnload: false });
      requireState(page.isClosed(), "设置页未关闭");
    });
  }
  await cleanupStep("断开本轮连接", async () => {
    await browser.disconnect();
    requireState(browser.connected === false, "连接未断开");
  });
  // 只有正常退出，或本轮成功发送 SIGTERM 且退出信号和状态码同时吻合，才允许通过。
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const outcome = await cleanupStep("核对本轮进程退出状态 " + signal, async () => {
      let sent = false;
      if (!exited) {
        try {
          child.kill(signal);
          sent = true;
        } catch {
          // 发送失败不能作为信号退出的依据，只能依据原句柄确认是否自行结束。
        }
      }
      const status = await observedExit;
      requireState(exited, "无法取得进程退出状态");
      const normal = status?.success === true && status.code === 0 && status.signal === null;
      const terminated = sent && signal === "SIGTERM" && status?.success === false &&
        status.signal === "SIGTERM" && status.code === 143;
      requireState(signal === "SIGTERM" && (normal || terminated), "进程异常退出或需要强制回收");
      return normal ? "正常退出" : "已发送的终止信号与退出状态吻合";
    });
    if (exited) {
      console.log("原始句柄已确认本轮进程结束", outcome ?? "退出状态核对未通过");
      break;
    }
  }
  if (!exited || !identity) {
    console.error("未确认进程退出或目录归属，保留临时目录");
    return;
  }
  await cleanupStep("移除并确认本轮临时目录", async (expired) => {
    const current = await profileIdentity(userDataDir);
    requireState(!expired() && identity.dev === current.dev && identity.ino === current.ino,
      "目录归属已变化或回收超时");
    await Deno.remove(userDataDir, { recursive: true });
    try {
      await Deno.lstat(userDataDir);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    throw new Error("临时目录仍存在");
  });
}

const session = await startBrowser(0);
const { browser } = session;
let ownedPage, expectedPage, identity;
try {
  identity = await cleanupStep("登记本轮临时目录", () => profileIdentity(session.userDataDir));
  const worker = await browser.waitForTarget((target) =>
    target.type() === "service_worker" &&
    /^chrome-extension:\/\/[a-p]{32}\/background_scripts\/main\.js$/.test(target.url()),
    { timeout: 10000 },
  );
  const root = "chrome-extension://" + new URL(worker.url()).hostname + "/pages/";
  await waitForOnboarding(browser, root);
  expectedPage = root + "mouse_options.html";
  const page = await browser.newPage();
  ownedPage = page;
  page.setDefaultTimeout(10000);
  await page.bringToFront();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  await page.setViewport({ width: 1280, height: 800 });
  const foreground = async () => {
    const expected = root + "mouse_options.html";
    requireState(page.target().type() === "page" && page.url().split("#")[0] === expected,
      "只允许操作本轮设置页");
    await page.bringToFront();
    requireState(await page.evaluate((url) =>
      chrome.runtime.getURL("pages/mouse_options.html") === url &&
      document.visibilityState === "visible" && document.hasFocus(), expected),
      "本轮设置页必须可见并获得焦点");
  };
  const press = async (key) => {
    await foreground();
    await page.keyboard.press(key);
  };
  const chooseLanguage = async (language) => {
    await foreground();
    requireState(await page.$eval("#language", (node) =>
      node.tagName === "SELECT" && !node.disabled && !node.closest("[inert]") &&
      node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible"
    ), "语言选项必须已显示且可操作");
    await page.select("#language", language);
  };
  const ready = async () => {
    await page.bringToFront();
    await page.waitForSelector('.browser-toolbox-main[data-settings-ready="true"]');
    await page.waitForSelector("#import-backup-refresh:not(:disabled)");
    await foreground();
  };
  const open = async (suffix) => {
    await page.goto(root + "mouse_options.html" + suffix, { waitUntil: "load" });
    await ready();
  };
  const reload = async () => {
    await page.reload({ waitUntil: "load" });
    await ready();
  };
  const section = async (id) => {
    const selector = 'button[data-section="' + id + '"]';
    const group = await page.$eval(selector, (button) => button.closest("[data-nav-group]").dataset.navGroup);
    const category = 'button[data-nav-category="' + group + '"]';
    if (await page.$eval(category, (button) => button.getAttribute("aria-expanded") === "false")) {
      await page.click(category);
    }
    await page.waitForSelector(selector, { visible: true });
    await page.click(selector);
    await page.waitForSelector('[data-panel="' + id + '"]:not([hidden])', { visible: true });
  };
  const field = (selector, value) =>
    page.$eval(selector, (node, next) => {
      node.value = next;
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
  const value = (selector) => page.$eval(selector, (node) => node.value);
  const clean = () => page.$eval("#save-settings", (button) => button.disabled);
  const save = async (key = "Control") => {
    requireState(!await clean(), "保存前应有未保存的修改");
    await foreground();
    await page.keyboard.down(key);
    try {
      await press("s");
    } finally {
      await page.keyboard.up(key);
    }
    await page.waitForFunction(() =>
      !document.querySelector("main").inert && document.querySelector("#save-settings").disabled &&
      document.querySelector("#save-status").textContent === BrowserToolboxI18n.message("saved") &&
      !document.querySelector("#settings-error").textContent
    );
  };
  const capture = () => page.evaluate(async () => {
    const snapshot = async () => JSON.stringify(await Promise.all([
      chrome.storage.sync.get(null), chrome.storage.local.get(null),
    ]));
    const before = await snapshot();
    globalThis.unchanged = async () => before === await snapshot();
  });
  const unchanged = () => page.evaluate(() => globalThis.unchanged());
  const focus = () => page.evaluate(() => document.activeElement.id);

  await open("#general");
  requireState(await page.evaluate(() =>
    chrome.runtime.getManifest().options_ui.page === "pages/options.html" &&
    document.querySelector('[data-panel=keyboard] a[href="options.html#advanced"]')?.target === "_blank"
  ), "原默认入口和反向高级设置入口必须共存");
  const toggle = "#browser-toolbox-sidebar-toggle";
  const search = "#settings-section-search";
  const expanded = () => page.$eval(toggle, (node) => node.getAttribute("aria-expanded") === "true");
  const preference = () => page.evaluate(() => localStorage.getItem("browserToolboxSidebarExpanded"));
  const resizeSidebar = async (width, expected) => {
    await page.setViewport({ width, height: 800 });
    await page.waitForFunction((selector, state) =>
      document.querySelector(selector).getAttribute("aria-expanded") === String(state),
      {}, toggle, expected);
    requireState(await page.evaluate(() =>
      [".browser-toolbox-nav-category", ".browser-toolbox-nav-item"].every((selector) =>
        parseFloat(getComputedStyle(document.querySelector(selector)).fontSize) >= 15
      )
    ), "展开和收起状态的导航字号均应至少为 15px");
  };
  requireState(await expanded() && await preference() === null, "首次桌面打开应自动展开");
  await resizeSidebar(1099, false);
  await resizeSidebar(1100, true);
  await page.click(toggle);
  await resizeSidebar(885, false);
  await resizeSidebar(1280, false);
  requireState(await preference() === "false", "自动切换不得覆盖手动收起偏好");
  await page.click(toggle);
  await resizeSidebar(885, false);
  await resizeSidebar(1280, true);
  requireState(await preference() === "true", "返回桌面应恢复展开偏好");
  const initialLanguage = await value("#language");
  for (const language of ["ja", "es"]) {
    await chooseLanguage(language);
    requireState(await page.evaluate(() => {
      const hint = document.querySelector(".browser-toolbox-save-hint");
      return hint.offsetHeight > 0 && getComputedStyle(hint).whiteSpace === "normal" &&
        document.querySelector("#save-settings").offsetHeight > 0 &&
        document.querySelector("#discard-changes").offsetHeight > 0;
    }), "修改后应显示可换行的提示和保存、放弃按钮");
    await save();
    await page.setViewport({ width: 390, height: 844 });
    await reload();
    // 测量主动滚到标题后的文字命中，不把整页坐标当成已出现在首屏的证据。
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    const deltaY = await page.$eval("[data-panel=general] h2", (title) =>
      Math.round(title.getBoundingClientRect().top - innerHeight / 2)
    );
    requireState(deltaY > 0, "窄屏场景需要能从页顶向下滚动到标题");
    await foreground();
    await page.mouse.move(190, 400);
    await page.mouse.wheel({ deltaY });
    await page.waitForFunction(() => {
      const title = document.querySelector("[data-panel=general] h2");
      const rect = title.getBoundingClientRect();
      return scrollY > 0 && rect.top >= 0 && rect.bottom <= innerHeight;
    });
    const visible = await page.evaluate((language) => {
      const title = document.querySelector("[data-panel=general] h2");
      const range = document.createRange();
      range.selectNodeContents(title);
      const rects = [...range.getClientRects()];
      return document.documentElement.lang === language && BrowserToolboxI18n.locale() === language &&
        document.querySelector("#language").value === language &&
        title.textContent === BrowserToolboxI18n.message("generalAndTheme") &&
        getComputedStyle(document.querySelector(".browser-toolbox-workspace-bar")).position === "static" &&
        rects.length > 0 && rects.every((r) =>
          r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight &&
          r.left >= 0 && r.right <= innerWidth &&
          title.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        );
    }, language);
    requireState(visible, "窄屏滚到常规标题后，每行文字应完整可见且命中标题");
    await section("siteRules");
    const firstRow = "#site-rules tr:first-child";
    await page.click(firstRow + " .browser-toolbox-rule-toggle");
    await page.click(firstRow + " details summary");
    requireState(await page.$eval(firstRow, (row) => {
      const fields = [...row.querySelectorAll(".browser-toolbox-site-profile-field")];
      const unchecked = row.querySelector("[data-module]:not(:checked)");
      return unchecked && getComputedStyle(unchecked, "::after").content === "none" &&
        fields.length > 0 && fields.every((node) =>
          node.clientWidth > 0 && node.scrollWidth <= node.clientWidth + 1
        );
    }) && await clean(), "窄屏配置档文字不得越界，未选复选框不应残留滑块，展开不应创建草稿");
    await section("general");
    await chooseLanguage(initialLanguage);
    await page.focus(search);
    for (const id of ["discard-changes", "save-settings", "general-enabled"]) {
      await press("Tab");
      requireState(await page.evaluate((id) => {
        const target = document.activeElement;
        const r = target.getBoundingClientRect();
        const hint = document.querySelector(".browser-toolbox-save-hint").getBoundingClientRect();
        return target.id === id && target.matches(":focus-visible") &&
          r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth &&
          hint.width > 0 && hint.height > 0 &&
          (hint.bottom <= r.top || hint.top >= r.bottom || hint.right <= r.left || hint.left >= r.right) &&
          target.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }, id), "390 宽保存提醒不能遮挡 Tab 焦点 " + id);
    }
    console.log("390 宽真实滚动和焦点命中通过", language);
    await save();
    await page.setViewport({ width: 1280, height: 800 });
    await reload();
  }
  for (const target of [false, true]) {
    if (await expanded() !== target) await page.click(toggle);
    const saved = await preference();
    await page.focus(search);
    await foreground();
    await page.keyboard.type("siteRules");
    requireState(await expanded() && await preference() === saved, "搜索展开不得写入偏好");
    await press("Escape");
    requireState(await expanded() === target && await clean(), "退出搜索应恢复原偏好且不创建草稿");
  }
  await page.click(toggle);
  await capture();
  const initialTheme = await value("#general-theme");
  const previewTheme = initialTheme === "cobalt" ? "slate" : "cobalt";
  await page.select("#general-theme", previewTheme);
  requireState(await page.evaluate(() => document.documentElement.dataset.btTheme) === previewTheme &&
    await unchanged() && !await clean(), "主题只应实时预览，不能提前写入设置");
  await page.click("#discard-changes");
  await page.waitForFunction(() => !document.querySelector("main").inert);
  requireState(await page.evaluate(() => document.documentElement.dataset.btTheme) === initialTheme &&
    await unchanged() && await clean(), "放弃草稿应恢复保存的主题");
  await section("mouse");
  requireState(await page.$eval("#gesture-canvas", (canvas) => canvas.tabIndex < 0),
    "画布不能保留无动作焦点");
  await page.focus("#clear-gesture");
  await press("Tab");
  requireState(await focus() === "gesture-keyboard", "从清除按钮可直接 Tab 到键盘等效操作");
  await press("Enter");
  requireState(await focus() === "gesture-pattern-input", "键盘入口必须展开高级区并定位方向输入");
  await foreground();
  await page.keyboard.type("U R");
  await press("Tab");
  requireState(await value("#gesture-pattern-input") === "↑ · →" && await clean(),
    "输入方向必须同步预览，未添加前不能更改配置");

  // 用隔离扩展原有的配置客户端构造带旧语法的 CRLF 基线，重开后只改主题。
  const oldSyntax = { keyMappings: "map a oldCommand\r\n# old\r\n", searchEngines: "missing-colon\r\n# old\r\n" };
  await page.evaluate(async (legacyPatch) => {
    const client = BrowserToolboxConfigurationClientInstance;
    const before = await client.read();
    await client.commit({ legacyPatch, baseline: { keyboard: before.keyboard } });
  }, oldSyntax);
  await reload();
  await section("general");
  await page.select("#general-theme", previewTheme);
  await save();
  await reload();
  requireState(await page.evaluate(async (old) => {
    const { keyboard } = await BrowserToolboxConfigurationClientInstance.read();
    return keyboard.keyMappings === old.keyMappings && keyboard.searchEngines === old.searchEngines;
  }, oldSyntax), "无关保存不能拒绝或重写未改动的旧语法和原始 CRLF");
  await capture();
  await section("keyboard");
  await field("#key-mappings", "map q unknownSyntheticCommand");
  await section("search");
  await field("#search-engines", "missing-colon");
  await page.click("#save-settings");
  requireState(await focus() === "key-mappings" && await value("#search-engines") === "missing-colon",
    "先定位键位错误并保留搜索草稿");
  await field("#key-mappings", "map q scrollDown");
  await page.click("#save-settings");
  requireState(await focus() === "search-engines" && await unchanged(),
    "定位搜索语法错误，两类存储均不变");
  const engine = "s: https://example.invalid/?q=%s Synthetic";
  await field("#search-engines", engine);
  requireState(await page.evaluate(() => {
    const target = document.querySelector("#search-engines");
    const button = document.querySelector("#save-settings");
    let clicks = 0;
    const listen = () => clicks++;
    button.addEventListener("click", listen);
    try {
      for (const extra of [
        { isComposing: true }, { keyCode: 229 }, { repeat: true }, { altKey: true },
        { shiftKey: true }, { metaKey: true }, { prevented: true },
      ]) {
        const event = new KeyboardEvent("keydown", {
          key: "s", ctrlKey: true, bubbles: true, cancelable: true, ...extra,
        });
        if (extra.prevented) event.preventDefault();
        target.dispatchEvent(event);
      }
      return clicks === 0 && !button.disabled;
    } finally {
      button.removeEventListener("click", listen);
    }
  }), "输入法、重复、冲突组合及已处理的保存键不得提交");
  await save();
  await reload();
  requireState(await value("#key-mappings") === "map q scrollDown" &&
    await value("#search-engines") === engine, "有效自定义规则应在重载后保留");

  await section("jsonFormatter");
  const bytes = "#document-max-auto-bytes";
  const preset = "#document-size-preset";
  requireState(await page.$eval('[data-panel=jsonFormatter] p', (node) =>
    ["JSON", "XML", "CSS", "JavaScript", "Java"].every((word) =>
      node.innerText.split(/[^A-Za-z]+/).includes(word)
    )
  ), "副标题要列出五种格式");
  await field(bytes, "1500000");
  requireState(await value(preset) === "custom", "非整 MiB 不可取整");
  await page.select(preset, "1048576");
  requireState(await value(bytes) === "1048576" && await page.$eval("#document-size-limits",
    (node) => node.textContent.split("1 MiB").length === 3), "预设应联动两组实际限制");
  await page.select(preset, "custom");
  requireState(await value(bytes) === "1500000", "切回自定义应恢复输入的精确字节");
  await save("Meta");
  await reload();
  requireState(await value(bytes) === "1500000" && await value(preset) === "custom",
    "自定义字节应无损重载");
  for (const exact of ["0", "5242880", "5242881", "10485760"]) {
    const custom = Number(exact) > 5 * 1024 * 1024;
    if (custom) await field(bytes, exact);
    else await page.select(preset, exact);
    await save();
    await reload();
    requireState(await value(bytes) === exact && await value(preset) === (custom ? "custom" : exact),
      "边界值应无损重载，超过自动上限的值应归为自定义");
    if (custom) requireState(await page.$eval("#document-size-limits", (node) =>
      ["2 MiB", "5 MiB", "10 MiB"].every((limit) => node.textContent.includes(limit))
    ), "存储值超过自动上限时，仍须说明两类格式的真实上限");
  }
  await capture();
  for (const bad of ["", "-1", "1.5", "10485761"]) {
    await field(bytes, bad);
    await page.click("#save-settings");
    requireState(await focus() === "document-max-auto-bytes" && await unchanged(),
      "空白、小数及越界字节不得写入");
  }
  await page.click("#discard-changes");
  await page.waitForFunction(() => !document.querySelector("main").inert);

  await section("siteRules");
  const originalRows = await page.$$eval("#site-rules tr[data-rule-id]", (rows) => rows.length);
  await page.click("#add-site-rule");
  const pattern = "#site-rules tr:last-child [data-field=pattern]";
  const profile = '#site-rules tr:last-child [data-profile-section=mouse][data-profile-field=enabled]';
  await field(pattern, "https://*.example.invalid/*");
  await page.click("#site-rules tr:last-child details summary");
  await page.select(profile, "true");
  await save();
  const site = "?siteOrigin=" + encodeURIComponent("https://docs.example.invalid") + "#siteRules";
  const alternatives = "#site-rule-alternatives";
  await open(site);
  requireState(!new URL(page.url()).search && await clean() &&
    await page.$eval(alternatives, (node) => !node.hidden), "通配命中应清除参数并等待选择");
  await page.click("#site-rule-edit-match");
  requireState(await page.$eval(pattern, (node) => node === document.activeElement) && await clean(),
    "编辑通配规则只定位，不自动添加精确规则");
  await open(site);
  await page.click("#site-rule-create-exact");
  requireState(await value(pattern) === "https://docs.example.invalid/*", "明确选择才创建精确规则");
  await page.click("#site-rules tr:last-child details summary");
  for (const [name, value] of [["triggerButton", "0"], ["nativeBypassModifier", "Alt"]]) {
    const field = "#site-rules tr:last-child [data-profile-field=" + name + "]";
    await page.select(field, value);
    await page.select(field, "");
    requireState(await page.$eval(field, (node) =>
      node.selectedOptions[0]?.textContent === BrowserToolboxI18n.message("settingsEProfileInherit")
    ), "站点配置应能单独恢复继承 " + name);
  }
  await page.select(profile, "false");
  await save();
  await reload();
  requireState(await value(profile) === "false", "显式关闭应保存并重载");
  await field("#site-rule-test-url", "https://docs.example.invalid/");
  await page.click("#test-site-rules");
  await page.click("#site-rule-test-explanation details summary");
  requireState(await page.$eval('[data-profile-source="mouse.enabled"]', (item) =>
    item.innerText.includes("https://docs.example.invalid/*") &&
    item.innerText.includes(BrowserToolboxI18n.message("settingsEProfileOff"))
  ), "精确规则显式关闭应优先于宽规则");
  const toggleRule = "#site-rules tr:last-child .browser-toolbox-rule-toggle";
  requireState(await page.$eval(pattern, (node) => !node.getClientRects().length),
    "重载后带配置档的规则默认只显示摘要");
  await page.click(toggleRule);
  await page.waitForSelector(profile, { visible: true });
  await page.select(profile, "");
  await field("#site-rule-test-url", "https://docs.example.invalid/");
  await page.click("#test-site-rules");
  requireState(await page.$eval('[data-profile-source="mouse.enabled"]', (item) =>
    item.textContent.includes("https://*.example.invalid/*") &&
    item.textContent.includes(BrowserToolboxI18n.message("settingsEProfileOn"))
  ), "恢复继承后应逐字段显示宽规则来源");
  await save();
  await reload();
  requireState(await value(profile) === "", "继承应无损重载");
  await open(site);
  requireState(await clean() && await page.$eval(alternatives, (node) => node.hidden) &&
    await page.$$eval("#site-rules tr[data-rule-id]", (rows) => rows.length) === originalRows + 2,
    "已有精确规则时不能重复新建");

  const trail = '#site-rules tr:last-child [data-profile-field=showTrail]';
  const hud = '#site-rules tr:last-child [data-profile-field=showCommandHud]';
  await page.select(trail, "true");
  await page.select(hud, "false");
  await page.click('#site-rules tr:last-child [data-action="duplicateRule"]');
  await page.select(trail, "false");
  await page.select(hud, "");
  await save();
  await open(site);
  requireState(await clean() && await page.evaluate(() => {
    const rows = [...document.querySelectorAll("#site-rules tr[data-rule-id]")];
    const select = document.querySelector("#site-rule-matching");
    const order = BrowserToolboxI18n.message("siteRuleOrder");
    const source = (name) => document.querySelector('[data-profile-source="mouse.' + name + '"]').textContent;
    return !select.closest("#site-rule-alternatives").hidden &&
      document.querySelector("#site-rule-create-exact").hidden &&
      select.value === rows.at(-1).dataset.ruleId &&
      select.options[1].value === rows.at(-2).dataset.ruleId &&
      select.options[0].text !== select.options[1].text &&
      source("showTrail").includes(order + " " + rows.length + " ·") &&
      source("showTrail").includes(BrowserToolboxI18n.message("settingsEProfileOff")) &&
      source("showCommandHud").includes(order + " " + (rows.length - 1) + " ·");
  }), "重复整站规则依次定位靠后和靠前条目，并区分不同字段的来源");
  await page.click("#site-rule-edit-match");
  requireState(await page.$eval(pattern, (node) => node === document.activeElement) && await clean(),
    "默认编辑高优先级整站规则，不能创建、删除或改写已有规则");

  await section("mouse");
  await field("#activation-distance", "38");
  await save();
  for (const [mode, before, after] of [["legacy", 38, 61], ["same", 61, 48]]) {
    await section("mouse");
    await field("#activation-distance", String(after));
    await section("backupAbout");
    await capture();
    for (const accepted of [false, true]) {
      await page.focus("#import-settings");
      await page.$eval("#import-settings", (input, mode, distance) => {
        let payload;
        if (mode === "legacy") {
          payload = { settingsVersion: "2.4.2", scrollStepSize: 77 };
        } else {
          const current = BrowserToolboxSettingsApplicationService.composeSettings(
            BrowserToolboxSettingsRepositoryInstance.getSettings(), Settings.getSettings(),
          );
          current.mouse.activationDistancePx = distance;
          payload = BrowserToolboxSettingsMigrations.createExportPayload(current);
        }
        const transfer = new DataTransfer();
        transfer.items.add(new File([JSON.stringify(payload)], "draft.json", { type: "application/json" }));
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, mode, after);
      await page.waitForSelector("#import-preview-dialog[open]");
      requireState(await page.evaluate((from, to) => {
        const text = document.querySelector("#import-preview-changed").textContent;
        const msg = BrowserToolboxI18n.message;
        return text.includes("activationDistancePx") && text.includes(from + " → " + to) &&
          document.querySelector("#import-preview-warning").textContent.includes(msg("settingsEDraftSaved")) &&
          !document.querySelector("#import-preview-description").textContent.includes(msg("importPreviewNoChanges")) &&
          !/map q|example\.invalid/.test(text);
      }, before, after), "摘要必须列出原存档到提交值的差异，文件等于草稿时也不能报无变化");
      await page.click(accepted ? "#import-preview-confirm" : "#import-preview-cancel");
      await page.waitForFunction(() => !document.querySelector("main").inert);
      if (!accepted) {
        requireState(await unchanged() && !await clean() && await value("#activation-distance") === String(after),
          "取消后保留激活距离草稿，两域存档不变");
      } else {
        await page.waitForFunction(() => document.querySelector("#save-status").textContent ===
          BrowserToolboxI18n.message("saved"));
        await reload();
        requireState(await clean() && await value("#activation-distance") === String(after) &&
          await page.evaluate(() => Settings.get("scrollStepSize") === 77),
          "确认后重载应与预览一致，保留一并保存的激活距离及键盘滚动步长");
      }
    }
  }
  await section("keyboard");
  await field("#key-mappings", "map q scrollUp");
  await section("backupAbout");
  await capture();
  for (const action of [
    "malformed", "Enter", "Escape", "close", "fallback", "missing",
    "CONFIGURATION_SYNC_ITEMS", "CONFIGURATION_SYNC_FREQUENCY", "missingButton",
  ]) {
    await page.$eval("#import-preview-dialog", (dialog, mode) => {
      delete dialog.showModal;
      if (mode === "missing") dialog.showModal = undefined;
      if (mode === "fallback") dialog.showModal = () => { throw new Error("synthetic"); };
      if (mode === "missingButton") dialog.querySelector("#import-preview-cancel").remove();
    }, action);
    await page.focus("#import-settings");
    await page.$eval("#import-settings", (input, mode) => {
      const payload = {
        settingsVersion: "2.4.2", keyMappings: "map z scrollDown",
        searchEngines: "x: https://example.invalid/?private-query=%s Test",
        unrelatedHistory: "secret-backup-value",
      };
      const transfer = new DataTransfer();
      const content = mode === "malformed" ? "private-parse-error" : JSON.stringify(payload);
      transfer.items.add(new File([content], "legacy.json", { type: "application/json" }));
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, action);
    if (action === "malformed") {
      await page.waitForFunction(() => !document.querySelector("main").inert &&
        document.querySelector("#settings-error").textContent === BrowserToolboxI18n.message("invalidSettings")
      );
      requireState(await unchanged() && !await clean(), "解析错误不得回显原文、覆盖存储或清空草稿");
      continue;
    }
    if (action === "missingButton") {
      await page.waitForFunction(() => !document.querySelector("main").inert &&
        document.querySelector("#settings-error").textContent === BrowserToolboxI18n.message("configurationUnavailable")
      );
      requireState(await unchanged() && !await clean() && await focus() === "import-settings",
        "缺少取消操作时必须停止导入、保留草稿和焦点");
      break;
    }
    await page.waitForSelector("#import-preview-dialog[open]");
    requireState(await page.evaluate(() => {
      const node = document.querySelector("#import-preview-dialog");
      const warning = document.querySelector("#import-preview-warning");
      const event = new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true });
      const unhandled = document.activeElement.dispatchEvent(event);
      return unhandled && document.activeElement.id === "import-preview-cancel" &&
        !warning.hidden && warning.textContent.includes(BrowserToolboxI18n.message("settingsEDraftReplaced")) &&
        node.textContent.includes("unrelatedHistory") && node.textContent.includes("→") &&
        !/secret-backup-value|private-query|map z|map q|example\.invalid/.test(node.textContent);
    }), "预览默认取消，警告草稿，保留安全字段名且屏蔽私有内容");
    if (action === "fallback") {
      await press("Tab");
      requireState(await focus() === "import-preview-confirm", "兼容预览应允许键盘到达确认按钮");
      await press("Tab");
      requireState(await focus() === "import-preview-cancel", "兼容预览中的 Tab 不得移出对话框");
    }
    if (action.startsWith("CONFIGURATION_SYNC_")) {
      // 仅替换这个测试页的提交边界，计数确认后发起的写入，实际存储不能变化。
      await page.evaluate(async (code) => {
        const service = BrowserToolboxSettingsApplicationService.SettingsApplicationService.prototype;
        const original = service.commit;
        const sync = document.querySelector("#browser-sync-enabled");
        const before = sync.checked;
        let attempts = 0;
        service.commit = () => {
          attempts++;
          return Promise.reject(Object.assign(new Error("private-sync-failure"), { code }));
        };
        try {
          const main = document.querySelector("main");
          const finished = new Promise((resolve, reject) => {
            const observer = new MutationObserver(() => {
              if (main.inert) return;
              observer.disconnect();
              clearTimeout(timer);
              resolve();
            });
            const timer = setTimeout(() => {
              observer.disconnect();
              reject(new Error("导入未结束"));
            }, 5000);
            observer.observe(main, { attributes: true, attributeFilter: ["inert"] });
          });
          document.querySelector("#import-preview-confirm").click();
          await finished;
          const key = code === "CONFIGURATION_SYNC_ITEMS"
            ? "settingsESyncItemsExceeded" : "settingsESyncFrequencyExceeded";
          if (attempts !== 1 || sync.checked !== before ||
            document.querySelector("#settings-error").textContent !== BrowserToolboxI18n.message(key)) {
            throw new Error("失败后必须分类提示，禁止切换同步或自行重试");
          }
        } finally {
          service.commit = original;
        }
      }, action);
    } else if (action === "close") {
      await page.$eval("#import-preview-dialog", (node) => node.close());
    } else {
      await press(["Escape", "missing"].includes(action) ? "Escape" : "Enter");
    }
    await page.waitForFunction(() => !document.querySelector("main").inert &&
      !document.querySelector("#import-preview-dialog").open && document.activeElement.id === "import-settings"
    );
    requireState(await unchanged() && await value("#key-mappings") === "map q scrollUp" &&
      !await clean(), "取消、关闭、兼容回退或错误不得写入、丢失草稿或改变同步开关");
  }
  requireState(errors.length === 0, "设置页出现运行错误");
  console.log("设置交互正文已完成，等待回收确认");
} finally {
  await releaseSession(session, ownedPage, expectedPage, identity).catch(() => {
    // 意外的收尾异常也必须使整项失败，但不能替换正文异常。
    cleanupFailures.push("回收流程异常");
    console.error("收尾失败，回收流程异常");
  });
}
requireState(cleanupFailures.length === 0, "设置交互资源回收未确认");
console.log("通过：搜索与手势、语法和保存、精确阈值、通配规则与继承、导入取消及兼容回退");
