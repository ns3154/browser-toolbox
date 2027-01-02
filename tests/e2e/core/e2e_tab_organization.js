#!/usr/bin/env -S deno run -A
// SPDX-License-Identifier: GPL-3.0-or-later
// 所有整理、关页、恢复仅在独立无头配置与本地合成标签中执行。
import { assert, clickReal, startIsolatedBrowser, waitFor } from "../helpers/tab_full_text_test_helpers.js";
import { deepStrictEqual } from "node:assert/strict";

const restoredPaths = [];
const server = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/workspace-")) restoredPaths.push(path);
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>整理测试</title><input value="草稿">',
      {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      },
    );
  },
);
const origin = "http://127.0.0.1:" + server.addr.port;
let started, list, worker;
try {
  started = await startIsolatedBrowser(server.addr.port);
  const { browser } = started;
  const target = browser.targets().find((item) =>
    item.type() === "service_worker" && item.url().endsWith("/background_scripts/main.js")
  );
  worker = await target.worker();
  const base = "chrome-extension://" + new URL(target.url()).hostname;
  const tab = (id) => worker.evaluate((id) => chrome.tabs.get(id).catch(() => null), id);
  const create = async (path) => {
    const page = await browser.newPage();
    await page.goto(origin + path);
    const id = await worker.evaluate(
      async (url) => (await chrome.tabs.query({ active: true })).find((row) => row.url === url)?.id,
      page.url(),
    );
    assert(Number.isInteger(id), "无法识别本次合成页");
    await waitFor(async () => (await tab(id))?.status === "complete", "合成页未完成");
    return { page, id };
  };
  const a = await create("/one"), b = await create("/two");
  const d1 = await create("/duplicate"), d2 = await create("/duplicate");
  const s1 = await create("/topic#chapter-1"),
    s2 = await create("/topic?utm_source=test#chapter-2"),
    s3 = await create("/topic#chapter-3");
  const later = await create("/closed-separately");
  const guarded = await create("/guarded"), untouched = await create("/untouched");
  const skipped = await create("/skipped"), afterSkip = await create("/after-skip");
  const refused = await create("/refused"), pending = await create("/pending");
  let dialogs = 0;
  for (const { page } of [guarded, skipped, pending]) {
    await page.bringToFront();
    await page.evaluate(() => {
      globalThis.addEventListener("beforeunload", (event) => {
        event.preventDefault();
        event.returnValue = "";
      });
    });
    await page.click("input");
    page.on("dialog", async (dialog) => {
      dialogs++;
      await dialog.dismiss().catch(() => {});
    });
  }
  list = await browser.newPage();
  const errors = [];
  list.on("pageerror", (error) => errors.push(error.message));
  list.on("console", (entry) => {
    if (entry.type() === "error") errors.push(entry.text());
  });
  await list.setViewport({ width: 1440, height: 1100 });
  await list.goto(base + "/pages/tab_list.html");
  const click = async (selector) => {
    const control = await list.waitForSelector(selector, { visible: true, timeout: 8000 });
    await control.evaluate((node) => node.scrollIntoView({ block: "nearest" }));
    await clickReal(list, list, selector);
  };
  const check = (id) => '#tabs input[data-tab-id="' + id + '"]';
  const select = (id) => click(check(id) + ":enabled:not(:checked)");
  const selectedIds = () =>
    list.$$eval(
      "#selected-tabs [data-remove-tab-id]",
      (nodes) => nodes.map((node) => Number(node.dataset.removeTabId)),
    );
  const search = (text) =>
    list.$eval("#query", (input, text) => {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, text);
  const containsMessage = (selector, key) =>
    list.$eval(selector, (node, key) => {
      const text = globalThis.BrowserToolboxI18n.message(key);
      return !node.hidden && text && text !== key && node.textContent.includes(text);
    }, key);
  const phase = async (name) => {
    await list.waitForFunction(
      (name) => {
        const dialog = document.getElementById("organize-dialog");
        return dialog.open && [name, "error"].includes(dialog.dataset.phase);
      },
      // 原生离开提示可能把管理页送到后台，此时没有动画帧。
      { timeout: 10000, polling: 50 },
      name,
    );
    const actual = await list.$eval("#organize-dialog", (el) => el.dataset.phase);
    assert(actual === name, "整理流程未进入 " + name + "，实际为 " + actual);
  };
  const closeDialog = async () => {
    await click("#organize-dismiss");
    await list.waitForSelector("#organize-dialog:not([open])");
  };
  const confirm = async () => {
    await phase("preview");
    await click("#organize-confirm:enabled");
    await phase("done");
  };
  const more = async (id, action) => {
    await select(id);
    await click("#organize-tabs");
    await phase("menu");
    await click('[data-batch-action="' + action + '"]');
    await confirm();
    await closeDialog();
  };
  await list.waitForSelector(check(untouched.id));
  console.log("开始验证批量静音及撤销、固定和取消固定");
  await select(b.id);
  await select(a.id);
  await click("#mute-selected-tabs");
  await phase("done");
  assert((await tab(a.id)).mutedInfo.muted && (await tab(b.id)).mutedInfo.muted, "静音未生效");
  await closeDialog();
  await click("#undo-tab-mute");
  await phase("done");
  assert(!(await tab(a.id)).mutedInfo.muted && !(await tab(b.id)).mutedInfo.muted, "撤销未生效");
  await closeDialog();
  await more(a.id, "pin");
  assert((await tab(a.id)).pinned, "未固定");
  await select(a.id);
  await click("#close-selected-tabs");
  await phase("preview");
  assert(
    await list.$("#organize-confirm:disabled") && !await list.$("[data-close-id]"),
    "不允许把固定页纳入普通关闭",
  );
  await closeDialog();
  await click("#clear-selection");
  await more(a.id, "unpin");
  assert(!(await tab(a.id)).pinned, "未取消固定");

  console.log("开始验证疑似同页只允许逐项选择，完全重复至少保留一页");
  await click("#view-similar");
  await list.waitForSelector(check(s1.id));
  assert(await list.$(check(s2.id)) && !await list.$(check(d1.id)), "重复或疑似分组不正确");
  assert(
    await list.$eval("#select-all", (el) => el.disabled) &&
      await list.$eval("#invert-selection", (el) => el.disabled),
    "疑似同页仍可批选",
  );
  console.log("开始验证疑似视图继承的批选逐项放行，匹配范围和全部范围分别确认");
  await click("#view-all");
  await search("/topic");
  await click("#select-all");
  const selected = await selectedIds();
  assert(
    selected.length === 3 && [s1, s2, s3].every(({ id }) => selected.includes(id)),
    "跨视图用例未选中三张疑似页",
  );
  await click("#view-similar");
  const checkTopicRows = async (all) => {
    // 三个合成地址均可完整展示，按标签身份核对，不能用预览行号代替窗口内位置。
    const topics = [
      [s1.id, "/topic#chapter-1"],
      [s2.id, "/topic?utm_source=test#chapter-2"],
      [s3.id, "/topic#chapter-3"],
    ];
    const expected = await Promise.all(topics.slice(0, all ? 3 : 1).map(async ([id, path]) => {
      const current = await tab(id);
      assert(Number.isInteger(current?.index) && current.index >= 0, "疑似页缺少窗口内位置");
      return { id, url: origin + path, number: "#" + String(current.index + 1).padStart(2, "0") };
    }));
    const valid = await list.evaluate((expected) => {
      const windowName = globalThis.BrowserToolboxI18n.message("tabManageCurrentWindow");
      const boxes = document.querySelectorAll("#organize-dialog [data-close-id]");
      const names = new Set();
      return boxes.length === expected.length && expected.every(({ id, url, number }) => {
        const box = Array.from(boxes).find((item) => item.dataset.closeId === String(id));
        const row = box?.closest("[data-batch-id]");
        const address = row?.querySelector(".organize-identity small");
        const source = row?.querySelector(".organize-source");
        const name = box?.getAttribute("aria-label");
        const visible = (node) => node?.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        const matches = (text) => text?.includes(windowName) && text.match(/#\d+/)?.[0] === number;
        if (!box || box.disabled || !visible(address) || address.innerText !== url ||
          !visible(source) || !matches(source.innerText) || !matches(name) || names.has(name) ||
          !address.id || !box.getAttribute("aria-describedby")?.split(/\s+/).includes(address.id) ||
          document.getElementById(address.id) !== address) return false;
        names.add(name);
        return true;
      });
    }, expected);
    assert(valid, "疑似页的地址、窗口序号、可访问名或地址关联不正确");
  };
  await search("/topic#chapter-1");
  for (const all of [false, true]) {
    await click("#close-selected-tabs");
    await list.waitForSelector("#scope-dialog[open]");
    assert(await list.$('#scope-dialog [value="matching"]:checked'), "默认范围不是当前匹配");
    if (all) await click('#scope-dialog [value="all"]');
    await click("#scope-continue:enabled");
    await phase("preview");
    assert(
      (await list.$$("[data-close-id]")).length === (all ? 3 : 1) &&
        !await list.$("[data-close-id]:checked") && await list.$("#organize-confirm:disabled") &&
        await containsMessage("#organize-warning", "tabOrganizeBulkCloseNote"),
      "已有批选未逐项确认就进入待关清单，或缺少风险提示",
    );
    await checkTopicRows(all);
    const chosen = all ? s3.id : s1.id;
    await click('[data-close-id="' + chosen + '"]');
    await phase("preview");
    assert(
      await list.$('[data-close-id="' + chosen + '"]:checked') &&
        (await list.$$("[data-close-id]:checked")).length === 1 &&
        await list.$("#organize-confirm:enabled") &&
        (await selectedIds()).join() === selected.join(),
      "单独勾选扩大了范围或改变了原选择顺序",
    );
    await checkTopicRows(all);
    if (!all) await closeDialog();
  }
  assert(await tab(s1.id) && await tab(s2.id) && await tab(s3.id), "逐项复核期间发生关页");
  await confirm();
  assert(
    await tab(s1.id) && await tab(s2.id) && !await tab(s3.id) &&
      (await selectedIds()).join() === selected.filter((id) => id !== s3.id).join(),
    "疑似视图未按本次放行清单关闭并保留其余选择",
  );
  console.log("开始验证显式恢复浏览器最近关闭项，最近一页可以不属于本批");
  assert(await containsMessage("#organize-note", "tabOrganizeRestoreScope"), "缺少恢复范围提示");
  await later.page.close();
  const lastUrl = origin + "/closed-separately";
  await waitFor(
    () =>
      worker.evaluate(
        async (url) =>
          (await chrome.sessions.getRecentlyClosed({ maxResults: 1 }))[0]?.tab?.url === url,
        lastUrl,
      ),
    "浏览器的最近关闭记录未更新到单独关闭的合成页",
  );
  await list.$eval("#organize-restore", (button) => button.click());
  assert(await list.$("#organize-restore:enabled"), "脚本点击消耗了恢复入口");
  await click("#organize-restore:enabled");
  await waitFor(async () => {
    const urls = await worker.evaluate(async () =>
      (await chrome.tabs.query({})).map((row) => row.url)
    );
    return urls.filter((url) => url === lastUrl).length === 1 &&
      !urls.includes(origin + "/topic#chapter-3");
  }, "没有只恢复最近关闭的合成页");
  await list.bringToFront();
  assert(await list.$("#organize-restore:disabled"), "同一结果可重发恢复请求");
  await closeDialog();
  await click("#clear-selection");
  await click("#clear-filters");
  await click("#view-duplicates");
  await click("#review-duplicates");
  await phase("preview");
  assert(await tab(d1.id) && await tab(d2.id), "未确认就关掉了副本");
  assert(
    await list.evaluate(() => document.activeElement.id === "organize-cancel"),
    "确认关闭的焦点应落在取消",
  );
  const original = Number(
    await list.$eval('[data-keep-id][aria-pressed="true"]', (node) => node.dataset.keepId),
  );
  const other = original === d1.id ? d2.id : d1.id;
  await click('[data-remove-id="' + original + '"]');
  assert(
    await list.$('[data-keep-id="' + original + '"][aria-pressed="true"]'),
    "最后保留项能被取消",
  );
  await click('[data-keep-id="' + other + '"]');
  await phase("preview");
  assert(await list.$("#organize-confirm:disabled"), "全保留时仍允许确认");
  await click('[data-remove-id="' + original + '"]');
  await confirm();
  assert(!await tab(original) && await tab(other), "清理后未按用户改选只保留指定页");
  assert(await tab(s1.id) && await tab(s2.id), "疑似同页被误关");
  await closeDialog();
  await click("#view-all");

  console.log("开始验证本机工作区暂存、预览、按需恢复和删除");
  await select(b.id);
  await select(a.id);
  await click("#tab-workspaces");
  await click("#workspace-new:enabled");
  await list.waitForSelector("#workspace-name");
  const urls = await list.$$eval(
    "#workspace-items bdi",
    (items) => items.map((item) => item.textContent),
  );
  assert(urls.join() === [origin + "/two", origin + "/one"].join(), "工作区未按勾选顺序预览");
  await click("#workspace-save:enabled");
  await list.waitForSelector('[data-workspace-action="preview"]');
  const stored = await list.evaluate(async () => {
    const key = "browserToolboxTabWorkspacesV1";
    return {
      local: Boolean((await chrome.storage.local.get(key))[key]),
      sync: (await chrome.storage.sync.get(key))[key],
    };
  });
  assert(stored.local && !stored.sync, "工作区必须仅保存在本机");
  await click("#workspace-close");
  await click("#close-selected-tabs");
  await phase("preview");
  assert(await tab(a.id) && await tab(b.id), "普通关闭的预览已执行写入");
  await confirm();
  assert(!await tab(a.id) && !await tab(b.id), "选中页未按确认关闭");
  await closeDialog();
  await click("#tab-workspaces");
  await click('[data-workspace-action="preview"]');
  await click("#workspace-items li:nth-child(2) input");
  await click("#workspace-restore:enabled");
  await waitFor(async () => {
    const opened = await worker.evaluate(async () =>
      (await chrome.tabs.query({})).map((item) => item.url)
    );
    return opened.includes(origin + "/two") && !opened.includes(origin + "/one");
  }, "恢复时扩大范围或未打开指定页");
  await click("#workspace-delete:enabled");
  await click("#workspace-confirm-delete:enabled");
  await list.waitForSelector("#workspace-new:enabled");
  assert(!await list.$('[data-workspace-action="preview"]'), "删除工作区后仍有旧项");
  await click("#workspace-close");

  console.log("开始验证异常工作区隔离、跨页变更撤销和单项删除");
  {
    const key = "browserToolboxTabWorkspacesV1";
    const good = { id: crypto.randomUUID(), name: "资料", urls: [origin + "/workspace-good"] };
    // 两个重复地址都可导航，错误地恢复其中一个也会留下请求记录。
    const bad = (i) => ({
      id: crypto.randomUUID(), name: "隐藏样本" + i, urls: Array(2).fill(origin + "/workspace-bad-" + i),
    });
    const mixed = [bad(1), good, bad(2)];
    const read = () => worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key);
    const write = (value) =>
      worker.evaluate((key, value) => chrome.storage.local.set({ [key]: value }), key, value);
    assert(await read() === undefined, "不能覆盖已有存量");
    await write(mixed);
    await click("#tab-workspaces");
    const remove = '[data-workspace-action="remove-invalid"]';
    const confirmInvalid = "#workspace-confirm-remove-invalid";
    const cancelInvalid = "#workspace-cancel-remove-invalid";
    const inspect = async (count) => {
      await list.waitForSelector(".tw-panel:not([aria-busy]) #workspace-new:disabled");
      assert(
        (await list.$$(remove)).length === count &&
          (await list.$$('[data-workspace-action="preview"]')).length === 1 &&
          await list.$eval("#workspace-dialog", (el) => !/隐藏样本|workspace-bad/.test(el.outerHTML)),
        "异常工作区未匿名隔离",
      );
    };
    await inspect(2);
    await click('[data-workspace-action="preview"]');
    await list.waitForSelector("#workspace-restore:enabled");
    assert(!await list.$("#workspace-rename, #workspace-delete"), "异常期间仍能普通写入");
    await click("#workspace-restore:enabled");
    await list.waitForSelector(".tw-panel:not([aria-busy]) #workspace-items input:disabled");
    await waitFor(() => restoredPaths.length, "正常工作区未恢复");
    await click("#workspace-back");
    await inspect(2);
    await click(remove);
    assert(await list.evaluate((id) => document.activeElement.matches(id), cancelInvalid),
      "异常删除未默认聚焦取消");
    await click(cancelInvalid);
    await inspect(2);
    deepStrictEqual(await read(), mixed);
    await click(remove);
    await list.waitForSelector(confirmInvalid);
    const changed = [mixed[2], good, mixed[0]];
    await write(changed);
    await list.waitForSelector("#workspace-refresh");
    assert(!await list.$(confirmInvalid) && await containsMessage("#workspace-status", "tabWorkspaceChanged"),
      "清单重排后仍沿用原意图");
    deepStrictEqual(await read(), changed);
    await click("#workspace-refresh");
    await inspect(2);
    await click(remove);
    await click(confirmInvalid);
    await inspect(1);
    deepStrictEqual(await read(), changed.slice(1));
    assert(await containsMessage("#workspace-status", "tabWorkspaceDeleted"), "未确认单项删除");
    await click("#workspace-close");
  }

  console.log("开始验证取消离开提示后暂停，不重发、不继续关闭余项");
  await select(guarded.id);
  await select(untouched.id);
  await click("#close-selected-tabs");
  await phase("preview");
  await click("#organize-confirm:enabled");
  await phase("paused");
  assert(dialogs === 1 && await tab(guarded.id) && await tab(untouched.id), "未确认时继续了关页");
  // 用户关闭原生对话框后切回管理页，明确复查并停止。
  await list.bringToFront();
  await click("#organize-confirm:enabled");
  await phase("paused");
  assert(dialogs === 1 && await tab(untouched.id), "重新检查不应重发关闭请求");
  await click("#organize-cancel");
  await phase("done");
  assert(await tab(untouched.id), "已停止仍在关页");
  await closeDialog();
  await click("#clear-selection");

  // 停止只取消余项。新批次仍须保护尚未确认结束的原生关页请求。
  await select(guarded.id);
  await click("#close-selected-tabs");
  await phase("preview");
  const protectedAgain = await list.evaluate((id) => {
    const row = document.querySelector('#organize-dialog [data-batch-id="' + id + '"]');
    const reason = globalThis.BrowserToolboxI18n.message("tabBatchReasonInFlight");
    return reason && reason !== "tabBatchReasonInFlight" && row?.dataset.status === "protected" &&
      row.querySelector(".organize-reason")?.textContent.trim() === reason &&
      document.querySelector("#organize-confirm").disabled;
  }, guarded.id);
  assert(
    protectedAgain && dialogs === 1 && await tab(guarded.id),
    "停止后重复关闭了未决标签或保护原因错误",
  );
  await closeDialog();
  await click("#clear-selection");

  console.log("开始验证手动跳过未决项，只处理余项");
  await select(skipped.id);
  await select(afterSkip.id);
  await click("#close-selected-tabs");
  await phase("preview");
  await click("#organize-confirm:enabled");
  await phase("paused");
  await list.bringToFront();
  assert(dialogs === 2 && await tab(afterSkip.id), "用户尚未跳过时误关余项");
  await click("#organize-skip");
  await phase("done");
  assert(
    dialogs === 2 && await tab(skipped.id) && !await tab(afterSkip.id) &&
      await list.$('[data-batch-id="' + skipped.id + '"][data-status="unconfirmed"]'),
    "跳过未决项没有准确执行或标注",
  );
  await closeDialog();
  await click("#clear-selection");

  console.log("开始验证混合结果仅复核明确失败项，首项注入一次拒绝，次项使用原生离开提示");
  await select(refused.id);
  await select(pending.id);
  await select(untouched.id);
  await click("#close-selected-tabs");
  await phase("preview");
  // 仅向独立测试后台注入首项明确拒绝。其余请求走真实接口，记录派发顺序和次数。
  const probe = await worker.evaluateHandle((id) => {
    const original = chrome.tabs.remove, calls = [];
    chrome.tabs.remove = function (target, ...rest) {
      calls.push(target);
      if (target === id && calls.length === 1) return Promise.reject(new Error("合成关页拒绝"));
      return original.call(chrome.tabs, target, ...rest);
    };
    return {
      calls,
      release() {
        chrome.tabs.remove = original;
      },
    };
  }, refused.id);
  try {
    await click("#organize-confirm:enabled");
    await phase("paused");
    assert(
      await list.$('[data-batch-id="' + refused.id + '"][data-status="failed"]'),
      "首项没有记录明确失败",
    );
    await click("#organize-skip");
    await phase("paused");
    await list.bringToFront();
    assert(
      dialogs === 3 && await tab(pending.id) && await tab(untouched.id),
      "次项未进入真实离开确认或继续关闭了余项",
    );
    await click("#organize-cancel");
    await phase("done");
    assert(
      !await list.$("#organize-restore") &&
        await list.$('[data-batch-id="' + pending.id + '"][data-status="unconfirmed"]') &&
        await list.$('[data-batch-id="' + untouched.id + '"][data-status="unexecuted"]') &&
        await containsMessage("#organize-warning", "tabOrganizeUnconfirmedNote"),
      "混合结果丢失未决提示、未执行项或误提供恢复",
    );
    await click("#organize-retry");
    await phase("preview");
    assert(
      await containsMessage("#organize-warning", "tabOrganizePreviousUnconfirmed") &&
        (await list.$$("[data-batch-id]")).length === 1 &&
        await list.$('[data-close-id="' + refused.id + '"]:checked') &&
        (await probe.evaluate((probe) => probe.calls)).join() === [refused.id, pending.id].join(),
      "重新核验遗漏未决提示、扩大了范围或未确认就重发",
    );
    await confirm();
    assert(
      dialogs === 3 && !await tab(refused.id) && await tab(pending.id) && await tab(untouched.id) &&
        (await probe.evaluate((probe) => probe.calls)).join() ===
          [refused.id, pending.id, refused.id].join() &&
        await containsMessage("#organize-warning", "tabOrganizePreviousUnconfirmed"),
      "明确确认后未按失败清单执行，或未决请求被重发",
    );
  } finally {
    await probe.evaluate((probe) => probe.release());
    await probe.dispose();
  }
  await closeDialog();
  await click("#clear-selection");

  console.log("开始验证休眠读回与按选择顺序移动到新窗口");
  await more(s1.id, "discard");
  assert((await tab(s1.id)).discarded === true, "休眠状态未得到证实");
  const currentWindow = (await tab(untouched.id)).windowId;
  await select(s2.id);
  await select(untouched.id);
  await click("#move-selected-tabs");
  await confirm();
  const moved = await tab(s2.id), second = await tab(untouched.id);
  assert(
    moved.windowId !== currentWindow && second.windowId === moved.windowId &&
      moved.index < second.index && (await tab(s1.id)).windowId === currentWindow,
    "移窗顺序或范围错误",
  );
  await list.bringToFront();
  await closeDialog();
  await select(untouched.id);
  await click("#move-selected-tabs");
  await phase("preview");
  await click('[name="organize-window"][value="' + currentWindow + '"]');
  await confirm();
  assert(
    (await tab(untouched.id)).windowId === currentWindow &&
      (await tab(s2.id)).windowId === moved.windowId,
    "移动至已有窗口的范围不正确",
  );
  deepStrictEqual(restoredPaths, ["/workspace-good"]);
  assert(errors.length === 0, "管理页运行异常：" + errors.slice(0, 3).join("\n"));
  console.log("标签整理、关闭保护和工作区恢复通过");
} catch (error) {
  if (list && !list.isClosed()) {
    console.error(
      "当前对话框",
      await list.evaluate(() => ({
        phase: document.querySelector("#organize-dialog")?.dataset.phase,
        status: [
          "organize-warning",
          "organize-summary",
          "organize-note",
          "workspace-status",
          "tab-list-status",
        ].map((
          id,
        ) => document.getElementById(id)?.textContent.slice(0, 100)),
      })).catch(() => null),
    );
  }
  throw error;
} finally {
  await started?.close();
  await server.shutdown();
}
