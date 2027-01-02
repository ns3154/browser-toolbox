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
  const waitSidebar = async (expected) => {
    await page.waitForFunction((selector, state) =>
      document.querySelector(selector).getAttribute("aria-expanded") === String(state),
      {}, toggle, expected);
    // 等待侧栏宽度 CSS 过渡（150ms）完成再校验最终像素宽度。
    await page.waitForFunction((isExpanded) => {
      const target = isExpanded ? 192 : 68;
      return Math.abs(document.querySelector(".browser-toolbox-sidebar").getBoundingClientRect().width - target) <= 1;
    }, { timeout: 2000 }, expected);
    requireState(await page.evaluate((isExpanded) => {
      const catSize = parseFloat(getComputedStyle(document.querySelector(".browser-toolbox-nav-category")).fontSize);
      const itemSize = parseFloat(getComputedStyle(document.querySelector(".browser-toolbox-nav-item")).fontSize);
      const sidebarWidth = document.querySelector(".browser-toolbox-sidebar").getBoundingClientRect().width;
      if (isExpanded) {
        return Math.abs(sidebarWidth - 192) <= 1 &&
          Math.abs(catSize - 11) <= 0.25 &&
          Math.abs(itemSize - 12.5) <= 0.25;
      }
      return Math.abs(sidebarWidth - 68) <= 1;
    }, expected), "侧栏展开与收起宽度及字号必须符合 V6 规范");
  };
  const resizeSidebar = async (width, expected) => {
    await page.setViewport({ width, height: 800 });
    await waitSidebar(expected);
  };
  const toggleSidebar = async (target) => {
    // 页面就绪时侧栏可能仍在展开，先等按钮到达最终位置，再单击并核对实际偏好。
    await waitSidebar(!target);
    await page.click(toggle);
    requireState(await expanded() === target && await preference() === String(target),
      "桌面侧栏单击后应切换显示状态并写入相同偏好");
    await waitSidebar(target);
  };
  requireState(await expanded() && await preference() === null, "首次桌面打开应自动展开");
  await resizeSidebar(1099, false);
  await resizeSidebar(1100, true);
  await toggleSidebar(false);
  await resizeSidebar(885, false);
  await resizeSidebar(1280, false);
  requireState(await preference() === "false", "自动切换不得覆盖手动收起偏好");
  await toggleSidebar(true);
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
    if (await expanded() !== target) await toggleSidebar(target);
    const saved = await preference();
    requireState(saved === String(target), "开始搜索前应已写入目标桌面偏好");
    await page.focus(search);
    await foreground();
    await page.keyboard.type("siteRules");
    requireState(await expanded() && await preference() === saved, "搜索展开不得写入偏好");
    await press("Escape");
    requireState(await value(search) === "" && await expanded() === target &&
      await preference() === saved && await clean(), "退出搜索应恢复原偏好且不创建草稿");
    await waitSidebar(target);
  }
  await toggleSidebar(false);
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
  const assertToolsTab = async (name, focused = false) => {
    const selector = {
      layout: "#popup-layout-builder .bt-builder-root",
      tools: "#browser-tool-directory-search",
      templates: "#markdown-template-manage",
    }[name];
    await page.waitForSelector(selector, { visible: true });
    requireState(await page.evaluate((name, focused) => {
      const tabs = [...document.querySelectorAll("[data-tools-tab]")];
      return !location.search && location.hash === "#toolsOverview" &&
        document.querySelector('[data-section="toolsOverview"]')?.getAttribute("aria-current") === "page" &&
        document.querySelector("#popup-builder-mode-switch").hidden === (name !== "layout") &&
        tabs.length === 3 && tabs.every((tab) => {
          const selected = tab.dataset.toolsTab === name;
          const panel = document.getElementById(tab.getAttribute("aria-controls"));
          return panel.dataset.toolsTabpanel === tab.dataset.toolsTab && panel.hidden === !selected &&
            tab.getAttribute("aria-selected") === String(selected) && tab.tabIndex === (selected ? 0 : -1) &&
            (!selected || !focused || document.activeElement === tab);
        });
    }, name, focused), `工具子页 ${name} 的路由、选中、焦点或显示状态错误`);
  };

  // 使用前一项测试留下的真实键盘草稿。页面重载也会丢失 capture 建立的同文档快照。
  await section("mouse");
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.click('a[data-tools-target="tools"]');
  await assertToolsTab("tools", true);
  for (const [key, tab] of [["ArrowRight", "templates"], ["ArrowRight", "layout"],
    ["ArrowLeft", "templates"], ["Home", "layout"], ["End", "templates"]]) {
    await press(key);
    await assertToolsTab(tab, true);
  }
  requireState(await page.evaluate(() => performance.timeOrigin) === documentStart &&
    await value("#key-mappings") === "map q scrollUp" && !await clean() && await unchanged(),
    "同页管理工具及键盘切换不得重载、丢弃或提交键盘草稿");

  await page.setViewport({ width: 1440, height: 900 });
  await page.click('[data-tools-tab="layout"]');
  await assertToolsTab("layout");
  await page.waitForSelector('#popup-layout-builder[data-layout-tier="wide"]');
  await page.click('[data-builder-mode="table"]');
  const label = 'input[data-label-block-id="tool:json.format"]';
  const undo = '[data-builder-action="undo"]';
  const aligned = async (main, drawer) => {
    await page.waitForSelector(".bt-builder-table-row", { visible: true });
    requireState(await page.evaluate((main, drawer) => {
      const tables = [...document.querySelectorAll(".bt-builder-table")];
      return tables.length === 2 && document.querySelectorAll("[data-library-id]").length === 40 - main - drawer &&
        tables.every((table, i) => {
          const head = [...table.querySelectorAll(".bt-builder-table-head > span")]
            .map((el) => el.getBoundingClientRect());
          const rows = [...table.querySelectorAll(".bt-builder-table-row")];
          return rows.length === [main, drawer][i] && head.length === 6 &&
            rows.every((row) => row.children.length === 6 && head.every((h, col) => {
              const r = row.children[col].getBoundingClientRect();
              return h.width > 0 && r.width > 0 &&
                Math.abs(h.left - r.left) <= 2 && Math.abs(h.right - r.right) <= 2;
            }));
        });
    }, main, drawer), `1440px 的 ${main}+${drawer} 完整表格应逐行对齐六列，且库与已装配数量互补`);
  };
  const selected = async (id, text = null) => {
    requireState(await page.evaluate((id, text) => {
      const rows = document.querySelectorAll("[data-editor-row].is-selected");
      const cells = document.querySelectorAll(".bt-popup-cell.is-selected");
      return rows.length === 1 && rows[0].dataset.editorRow === id &&
        cells.length === 1 && cells[0].dataset.blockId === id &&
        cells[0].querySelector("button")?.getAttribute("aria-pressed") === "true" &&
        (text === null || cells[0].querySelector(".bt-popup-block-text").textContent === text);
    }, id, text), `${id} 应为编辑区和预览唯一选中项，显示最新名称`);
  };
  const replaceLabel = async (text) => {
    await page.focus(label);
    await page.evaluate(() => document.activeElement.select());
    await page.keyboard.sendCharacter(text);
    requireState(await value(label) === text, "名称输入必须保留原文");
  };
  await aligned(7, 9);
  await page.click('[data-editor-row="tool:codec.transform"] .bt-builder-table-name');
  await selected("tool:codec.transform");
  await replaceLabel("格式化");
  await selected("tool:json.format", "格式化");
  await page.click('button[data-block-id="tool:codec.transform"]');
  await selected("tool:codec.transform");
  requireState(await page.evaluate(() => document.activeElement.dataset.labelBlockId === "tool:codec.transform"),
    "点击预览应把焦点落到对应行的名称框");
  await page.focus('button[data-block-id="tool:json.format"]');
  await press("Enter");
  await selected("tool:json.format", "格式化");
  requireState(await page.evaluate((selector) => document.activeElement.matches(selector) &&
    document.activeElement.matches(":focus-visible"), label), "键盘激活预览应定位对应输入框并显示焦点");

  // 单独模拟输入法事件，保存快捷键仍由浏览器发送。未确认的文字不能写入预览或存储。
  await page.evaluate(() => {
    const input = document.activeElement;
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.value = "格式化中";
    input.dispatchEvent(new InputEvent("input", {
      bubbles: true, data: "中", isComposing: true, inputType: "insertCompositionText",
    }));
  });
  await page.keyboard.down("Control");
  try {
    await press("s");
  } finally {
    await page.keyboard.up("Control");
  }
  requireState(await page.evaluate((selector) => {
    const input = document.querySelector(selector);
    if (document.activeElement !== input || input.value !== "格式化中" ||
      document.querySelector("#settings-error").textContent !== BrowserToolboxI18n.message("popupLabelComposingError") ||
      document.querySelector(".bt-popup-cell.is-selected .bt-popup-block-text")?.textContent !== "格式化") return false;
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中" }));
    return !input.hasAttribute("aria-invalid") && document.activeElement === input;
  }, label) && await unchanged(), "组合阶段应阻止提交，保留原输入框并在确认后清除错误");
  await selected("tool:json.format", "格式化中");
  await press("Backspace");
  await selected("tool:json.format", "格式化");

  // 不改变侧栏断点。直接向拼装台提供边界两侧的真实内容盒宽度，等待 ResizeObserver 完成。
  const host = "#popup-layout-builder";
  const previousStyle = await page.$eval(host, (node) => node.getAttribute("style"));
  const setSelection = () => page.evaluate((selector) => {
    const input = document.querySelector(selector);
    input.focus();
    input.setSelectionRange(1, 3, "backward");
  }, label);
  await page.click('[data-builder-action="previewDrawer"]');
  await setSelection();
  try {
    for (const [width, tier] of [[1100, "wide"], [1099, "medium"], [960, "medium"],
      [959, "compact"], [800, "compact"], [799, "narrow"], [800, "compact"], [960, "medium"], [1100, "wide"]]) {
      await page.evaluate((selector, width) => {
        const node = document.querySelector(selector);
        node.style.boxSizing = "content-box";
        node.style.width = width + "px";
      }, host, width);
      await page.waitForFunction((selector, width, tier) => {
        const node = document.querySelector(selector);
        const style = getComputedStyle(node);
        return node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) === width &&
          node.dataset.layoutTier === tier && node.querySelector(".bt-builder-root").classList.contains("is-tier-" + tier);
      }, { timeout: 2000 }, host, width, tier);
      requireState(await page.evaluate((selector, single) => {
        const workspace = document.querySelector(".bt-builder-workspace");
        const input = document.querySelector(selector);
        return getComputedStyle(workspace).gridTemplateColumns.split(" ").length === (single ? 1 : 2) &&
          workspace.firstElementChild.classList.contains(single ? "bt-builder-preview-pane" : "bt-builder-editor-col") &&
          document.activeElement === input && input.value === "格式化" &&
          input.selectionStart === 1 && input.selectionEnd === 3 && input.selectionDirection === "backward" &&
          !document.querySelector('[data-builder-action="undo"]').disabled;
      }, label, width < 960), `${width}px 净宽应保留预览顺序、列数、选区、名称与撤销记录`);
      if (width === 959) {
        await page.click('[data-builder-action="foldPreview"][aria-expanded="false"]');
        await page.waitForSelector(".bt-builder-preview-mount", { visible: true });
        await setSelection();
      }
      await selected("tool:json.format", "格式化");
      requireState(await page.evaluate(() =>
        document.querySelector("#bt-preview-drawer-toggle")?.getAttribute("aria-expanded") === "true" &&
        !!document.querySelector("#bt-preview-drawer:not([hidden])")?.getClientRects().length
      ), `${width}px 切换后预览抽屉应保持展开`);
    }
  } finally {
    await page.evaluate((selector, style) => {
      const node = document.querySelector(selector);
      if (style === null) node.removeAttribute("style");
      else node.setAttribute("style", style);
    }, host, previousStyle);
  }

  const rejectLongLabel = async () => {
    await replaceLabel("字".repeat(25));
    await page.click('[data-tools-tab="tools"]');
    await assertToolsTab("tools");
    await page.click("#save-settings");
    await assertToolsTab("layout");
    requireState(await page.evaluate((selector) => {
      const input = document.querySelector(selector);
      const hint = document.getElementById(input.getAttribute("aria-describedby"));
      const expected = BrowserToolboxI18n.message("popupLabelTooLongError").replace("{max}", "24");
      return input === document.activeElement && input.value === "字".repeat(25) &&
        input.getAttribute("aria-invalid") === "true" && hint?.getClientRects().length &&
        hint.textContent === expected && document.querySelector("#settings-error").textContent === expected &&
        !document.querySelector('[data-builder-action="undo"]').disabled;
    }, label) && await unchanged() && !await clean(), "25 码点应阻止旧值提交并把焦点带回布局的错误字段");
  };
  await rejectLongLabel();
  await replaceLabel("格式化");
  requireState(await page.$eval(label, (node) => !node.hasAttribute("aria-invalid") &&
    !node.hasAttribute("aria-describedby")), "纠正后应清除字段错误");
  await page.click('[data-preset="geekCompact"]');
  await aligned(10, 4);
  await replaceLabel("已保存名称");
  await save();
  requireState(await page.$eval(undo, (button) => button.disabled) &&
    await value("#key-mappings") === "map q scrollUp", "保存应清空撤销栈并保留其他分区的编辑");
  await selected("tool:json.format", "已保存名称");
  await reload();
  await assertToolsTab("layout");
  await page.waitForSelector('#popup-layout-builder[data-layout-tier="wide"]');
  await page.click('[data-builder-mode="table"]');
  requireState(await value(label) === "已保存名称" && await page.$eval(undo, (button) => button.disabled),
    "保存重开应保留新名称且无旧撤销记录");
  await capture();
  await rejectLongLabel();
  await page.click('[data-editor-row="tool:json.format"] .bt-builder-row-actions .is-danger');
  requireState(await page.evaluate(() =>
    !document.querySelector('[data-editor-row="tool:json.format"], [data-block-id="tool:json.format"]') &&
    !!document.querySelector('[data-library-id="tool:json.format"]')
  ), "移除非法项后应回到积木库");
  await save();
  await reload();
  await assertToolsTab("layout");
  requireState(await page.evaluate(async () => {
    const { tools } = (await BrowserToolboxConfigurationClientInstance.read()).toolboxSource.value;
    const id = "tool:json.format";
    return tools.popup.preset === "geekCompact" && tools.popup.main.length === 9 &&
      !tools.popup.main.includes(id) && !tools.popup.drawer?.includes(id) && !tools.popup.overrides?.[id] &&
      !tools.pinnedIds.includes("json.format") && !document.querySelector('[data-block-id="tool:json.format"]') &&
      !!document.querySelector('[data-library-id="tool:json.format"]') &&
      document.querySelector('[data-builder-action="undo"]').disabled;
  }), "删除非法名称所属积木后应能保存，重开后布局、固定项、预览及撤销栈均不得残留");

  for (const width of [540, 390]) {
    await page.setViewport({ width, height: 800 });
    await page.waitForSelector('#popup-layout-builder[data-layout-tier="narrow"] .bt-builder-root.is-tier-narrow');
    if (width === 540) await resizeSidebar(540, false);
    requireState(await page.evaluate(() =>
      document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector(".bt-builder-workspace").firstElementChild.classList.contains("bt-builder-preview-pane") &&
      !!document.querySelector("[data-editor-row].is-selected .bt-builder-inspector.is-inline")?.getClientRects().length
    ), `${width}px 窄窗应预览在前、属性就近展开且无整页横向滚动`);
  }
  // 前面的搜索场景结束时已手动收起侧栏。窄窗往返不能改写桌面偏好，1280px 下净宽仍超过 1100px。
  requireState(await preference() === "false", "窄窗往返不得改写桌面收起偏好");
  await resizeSidebar(1280, false);
  await page.waitForSelector('#popup-layout-builder[data-layout-tier="wide"] .bt-builder-root.is-tier-wide',
    { visible: true });
  // 最后一次重绘可能替换整棵树，操作前在同一轮求值内重新定位。
  await page.evaluate(() => {
    const button = document.querySelector('[data-builder-action="restoreDefault"]:enabled');
    if (!button?.getClientRects().length) throw new Error("恢复默认按钮未就绪");
    button.click();
  });
  await save();

  // 真实链接、重复或非法的一次性参数、设置搜索应进入正确子页，且不自动保存或加载模板。
  for (const [query, tab] of [
    ["?toolsTab=tools", "tools"], ["?toolsTab=templates", "templates"],
    ["?toolsTab=templates&toolsTab=tools", "layout"], ["?toolsTab=missing", "layout"],
  ]) {
    await open(query + "#toolsOverview");
    await assertToolsTab(tab);
    requireState(await clean(), "消费一次性工具子页参数不能制造草稿");
  }
  await capture();
  for (const [key, tab, selector] of [
    ["toolDirectorySearch", "tools", "#browser-tool-directory-search"],
    ["markdownTemplateManage", "templates", "#markdown-template-manage"],
    ["popupModeTable", "layout", '[data-builder-mode="table"]'],
  ]) {
    await page.focus(search);
    const query = await page.evaluate((key) => BrowserToolboxI18n.message(key), key);
    await page.keyboard.sendCharacter(query);
    await press("Enter");
    await assertToolsTab(tab);
    requireState(await page.evaluate((selector) =>
      document.activeElement.matches(selector) && !!document.activeElement.getClientRects().length &&
      !document.querySelector("#markdown-template-settings .markdown-template-view"), selector),
      `设置搜索 ${key} 应定位到可见控件且不自动打开模板编辑器`);
    await page.focus(search);
    await press("Escape");
    requireState(await value(search) === "", "Esc 应清空设置搜索");
  }
  requireState(await clean() && await unchanged(), "搜索与子页切换只应改变视图");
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
