/**
 * 标签页列表搜索的单元测试。
 * 测试输入为模拟 tabs API 数据，输出为排序和扩展 URL 过滤断言。
 */
import { jsdomStub } from "../../test_helper.js";
import { createPage } from "../../../../pages/tab_list/tab_list.js";
import { duplicateGroups, groupInDisplayOrder, invalidateSnapshot, matchesSnapshot, snapshot, updateSelection, visibleTab } from "../../../../pages/tab_list/model.js";

const waitForRefresh = () => new Promise((resolve) => setTimeout(resolve, 80));
const waitForToggle = () => new Promise((resolve) => setTimeout(resolve, 0));
const waitForCondition = async (condition) => {
  const deadline = Date.now() + 2500;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.isTrue(condition());
};
function openRowMenu(row) {
  const details = row.querySelector("details");
  if (!details.open) details.querySelector("summary").click();
  assert.isTrue(details.open);
  assert.equal(3, details.querySelectorAll(".tab-row-menu button").length);
  return details;
}
function fakeEvent() {
  const listeners = [];
  return { addListener(fn) { listeners.push(fn); }, emit(...args) { for (const fn of listeners) fn(...args); } };
}
// jsdom 替换全局文档时不会触发 pagehide。先让旧列表撤销定时刷新并作废在途查询。
let pageWindow;
function unloadPage() {
  if (!pageWindow) return;
  pageWindow.dispatchEvent(new pageWindow.Event("pagehide"));
  pageWindow = null;
}
async function makePage(options = {}) {
  unloadPage();
  await jsdomStub("pages/tab_list.html");
  pageWindow = window;
  let setViewportWidth = () => {};
  if (options.viewportWidth != null) {
    let width = options.viewportWidth;
    const listeners = [];
    Object.defineProperty(window, "innerWidth", { configurable: true, get: () => width });
    window.matchMedia = (query) => ({
      media: query, get matches() { return width <= 800; },
      addEventListener(type, listener) { if (type === "change") listeners.push(listener); },
    });
    setViewportWidth = (next) => {
      const wasNarrow = width <= 800; width = next;
      if (wasNarrow !== (width <= 800)) for (const listener of listeners) listener({ matches: width <= 800 });
    };
  }
  stub(globalThis, "BrowserToolboxI18n", { message: (key) => ({
    tabManageOverLimit: "tabManageOverLimit {count}", linkCopyFilterAll: "全部 {count}",
    linkCopyFilterSkipped: "复制时跳过 {count}", linkCopyCopyValid: "仅复制可用的 {count} 条",
  })[key] || options.messages?.[key]?.message || key });
  if (options.messages) for (const node of document.querySelectorAll("[data-i18n]")) {
    const translated = options.messages[node.dataset.i18n]?.message;
    if (translated) node.textContent = translated;
  }
  window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  window.HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  const events = Object.fromEntries(["onCreated", "onMoved", "onActivated", "onRemoved", "onDetached", "onAttached", "onReplaced", "onUpdated"].map((name) => [name, fakeEvent()]));
  const navigation = Object.fromEntries(["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated", "onErrorOccurred"].map((name) => [name, fakeEvent()]));
  const own = { id: 99, windowId: 1, incognito: false, url: "chrome-extension://test/pages/tab_list.html" };
  const values = [
    { id: 1, windowId: 1, incognito: false, index: 0, status: "complete", title: "一", url: "https://same.test:8443/a", lastAccessed: 30 },
    { id: 2, windowId: 1, incognito: false, index: 1, status: "complete", title: "二", url: "https://other.test/b", lastAccessed: 20 },
    { id: 3, windowId: 2, incognito: false, index: 0, status: "complete", title: "三", url: "https://same.test:9443/c", lastAccessed: 10 },
    { id: 4, windowId: 2, incognito: true, index: 1, status: "complete", title: "private-title", url: "https://private.invalid/secret" },
  ];
  values.push(...(options.extraTabs || []));
  const wins = [{ id: 1, type: "normal", incognito: false }, { id: 2, type: "normal", incognito: false }, { id: 3, type: "normal", incognito: true }];
  let gets = 0, frames = 0;
  const requests = [];
  const api = {
    tabs: { ...events, async getCurrent() { return { ...own }; }, async query() { return values.map((tab) => ({ ...tab })); },
      async get(id) { gets++; const tab = id === own.id ? own : values.find((value) => value.id === id); if (!tab) throw new Error("missing"); return { ...tab }; },
      async update(id) { return { windowId: values.find((tab) => tab.id === id)?.windowId }; }, async remove() {} },
    windows: { async getAll() { return wins.map((win) => ({ ...win })); }, async update() {}, onRemoved: fakeEvent() },
    webNavigation: { ...navigation, async getFrame({ tabId }) { frames++; const tab = values.find((value) => value.id === tabId); return { documentId: `doc-${tabId}`, url: tab.url, documentLifecycle: "active" }; } },
    runtime: { async sendMessage(request) {
      requests.push(request);
      return request.handler === "browserToolbox.markdownBatch" && request.action === "preview"
        ? { ok: true, items: request.items } : { ok: false };
    } },
  };
  const page = createPage(api, { browserKind: "chromium", ...(options.createLinkCopy ? { createLinkCopy: options.createLinkCopy } : {}) });
  const ready = page.initialize(options.appearanceReady);
  if (options.duringInit) await options.duringInit(api, own);
  await ready;
  return { api, own, values, wins, events, navigation, requests, setViewportWidth, calls: () => ({ gets, frames }) };
}

context("BrowserToolbox tab list", () => {
  let restoreClipboard = null;
  function mockClipboard(value) {
    const target = globalThis.navigator;
    const original = Object.getOwnPropertyDescriptor(target, "clipboard");
    // 使用可写替身，并在每条测试结束时恢复原描述符或删除新增属性。
    restoreClipboard = () => original ? Object.defineProperty(target, "clipboard", original) : delete target.clipboard;
    Object.defineProperty(target, "clipboard", { configurable: true, writable: true, value });
  }
  teardown(() => {
    unloadPage();
    restoreClipboard?.();
    restoreClipboard = null;
  });

  should("替换模拟页面前取消上一页尚未触发的刷新", async () => {
    const previous = await makePage();
    let queries = 0;
    const query = previous.api.tabs.query;
    previous.api.tabs.query = () => { queries++; return query(); };
    previous.events.onMoved.emit(1, { windowId: 1 });
    await makePage();
    await waitForRefresh();
    assert.equal(0, queries);
    assert.equal(3, document.querySelectorAll("#tabs .tab-row").length);
  });

  should("rank a 50-tab result set without using the extension ID", () => {
    const tabs = Array.from({ length: 50 }, (_, index) => ({
      id: index + 1,
      index,
      title: `Project ${index + 1}`,
      url: `https://example.com/project-${index + 1}`,
    }));
    tabs.push({
      id: 100,
      index: 50,
      title: "chrome-extension://random-id/pages/tab_list.html",
      url: "chrome-extension://random-id/pages/tab_list.html",
    });

    const result = BrowserToolboxTabList.filterTabs(tabs, "project 49");
    assert.equal(1, result.length);
    assert.equal(49, result[0].id);
  });

  should("keep extension page titles searchable when they are not URL placeholders", () => {
    const tabs = [{
      id: 1,
      index: 0,
      title: "Browser Toolbox settings",
      url: "chrome-extension://random-id/pages/mouse_options.html",
    }];
    assert.equal(1, BrowserToolboxTabList.filterTabs(tabs, "settings").length);
  });

  should("支持按完整网址和不带协议的地址搜索普通标签页", () => {
    const url = "http://example.test:8080/report?week=12#summary";
    const tabs = [
      { id: 1, index: 0, title: "统计", url },
      { id: 2, index: 1, title: "Browser Toolbox", url: "chrome-extension://random-id/pages/report.html" },
    ];
    for (const query of [url, "example.test:8080/report", "/report?week=12#summary"]) {
      assert.equal([1], BrowserToolboxTabList.filterTabs(tabs, query).map((tab) => tab.id));
    }
    assert.equal([], BrowserToolboxTabList.filterTabs(tabs, "random-id/pages"));
  });

  should("保留位于长标题末尾的模糊匹配并继续按分数排序", () => {
    const tabs = [
      { id: 1, index: 0, title: "团队联调排期与功能范围说明及上周问题跟进和验收记录补充文档预算" },
      { id: 2, index: 1, title: "预算报告" },
      { id: 3, index: 2, title: "上线清单" },
    ];
    assert.equal([2, 1], BrowserToolboxTabList.filterTabs(tabs, "预算").map((tab) => tab.id));
  });
  should("链接清单只包含用户选中的快照并按选中顺序排列", () => {
    const api = BrowserToolboxTabList;
    const second = api.selectedTabSnapshot({ id: 2, windowId: 9, title: "乙", url: "https://example.test/b", incognito: false });
    const first = api.selectedTabSnapshot({ id: 1, windowId: 7, title: "甲", url: "https://example.test/a", incognito: true });
    assert.equal([2, 1], [second, first].map((item) => item.tabId));
    assert.isTrue(first.incognito);
    assert.equal("乙\nhttps://example.test/b\n\n甲\nhttps://example.test/a", api.formatTabLinks([second, first]));
  });

  should("只能选择明确同隐私环境的网页，风险链接不得静默输出", () => {
    const api = BrowserToolboxTabList;
    assert.isTrue(api.eligibleTab({ url: "https://example.test/", incognito: false }, false));
    assert.isFalse(api.eligibleTab({ url: "https://example.test/", incognito: true }, false));
    assert.isFalse(api.eligibleTab({ url: "chrome://settings/", incognito: false }, false));
    assert.isFalse(api.eligibleTab({ url: "https://example.test/", incognito: false }, null));
    assert.isFalse(api.eligibleTab({ url: "https://example.test/" }, false));
    const raw = "https://user:password@example.test/docs?chapter=1&token=synthetic-secret&X-Amz-Signature=synthetic-signature#state=synthetic";
    assert.throwsError(() => api.cleanListUrl(raw));
    assert.throwsError(() => api.formatTabLinks([{ title: raw, url: raw }]));
  });

  should("先隔离窗口、隐私和隐藏状态，Firefox 容器未知不形成重复组", () => {
    const context = { tabId: 99, windowId: 1, incognito: false };
    const windows = new Map([[1, { type: "normal", incognito: false }], [2, { type: "popup", incognito: false }]]);
    const base = { id: 1, windowId: 1, incognito: false, hidden: false, url: "https://same.test/", status: "complete" };
    assert.isTrue(visibleTab(base, context, windows, "firefox"));
    assert.isFalse(visibleTab({ ...base, hidden: true }, context, windows, "firefox"));
    assert.isFalse(visibleTab({ ...base, hidden: undefined }, context, windows, "firefox"));
    assert.isFalse(visibleTab({ ...base, incognito: undefined }, context, windows, "chromium"));
    assert.isFalse(visibleTab({ ...base, windowId: 2 }, context, windows, "chromium"));
    assert.isFalse(visibleTab({ ...base, id: 99 }, context, windows, "chromium"));
    const pair = [base, { ...base, id: 2 }], safe = () => ({ status: "kept" });
    assert.equal(0, duplicateGroups(pair, "firefox", safe).length);
    assert.equal(1, duplicateGroups(pair, "chromium", safe).length);
    assert.equal(0, duplicateGroups(pair, "chromium", () => ({ status: "review" })).length);
  });

  should("分组后的展示顺序决定批选顺序，代次失效清除旧值", () => {
    const tabs = [
      { id: 1, windowId: 1, incognito: false, url: "https://a.test/1" },
      { id: 2, windowId: 1, incognito: false, url: "https://b.test/2" },
      { id: 3, windowId: 1, incognito: false, url: "https://a.test/3" },
    ];
    const groups = groupInDisplayOrder(tabs, (tab) => new URL(tab.url).hostname);
    const selected = new Map();
    updateSelection(selected, [...groups.values()].flat(), true, () => 4);
    assert.equal([1, 3, 2], [...selected.keys()]);
    updateSelection(selected, [tabs[0]], false, () => 4);
    updateSelection(selected, [tabs[0]], true, () => 4);
    assert.equal([3, 2, 1], [...selected.keys()]);
    const item = snapshot(tabs[0], 4);
    assert.isTrue(matchesSnapshot(item, tabs[0], 4));
    assert.isFalse(matchesSnapshot(item, tabs[0], 5));
    const invalid = invalidateSnapshot(item);
    assert.isTrue(invalid.invalid);
    assert.isFalse(Object.hasOwn(invalid, "url"));
    assert.isFalse(Object.hasOwn(invalid, "title"));
  });

  should("增量更新复用行、组和焦点，按主机分组及展示顺序全选", async () => {
    const page = await makePage();
    assert.isFalse(document.body.textContent.includes("private-title"));
    const group = document.querySelector('#tabs button[data-action="toggle-group"]');
    group.focus(); group.click();
    assert.equal(group, document.activeElement);
    group.click();
    const row = document.querySelector('#tabs li[data-tab-id="1"]');
    const menu = row.querySelector("details"), summary = menu.querySelector("summary");
    menu.open = true; summary.focus();
    await waitForToggle();
    assert.equal(3, menu.querySelectorAll(".tab-row-menu button").length);
    page.values[1].title = "二修改";
    page.events.onUpdated.emit(2, { title: "二修改" }, { ...page.values[1] });
    await waitForRefresh();
    assert.equal(row, document.querySelector('#tabs li[data-tab-id="1"]'));
    assert.equal(summary, document.activeElement);
    assert.isTrue(menu.open);
    document.querySelector("#group-site").click();
    document.querySelector("#sort-order").value = "recent";
    document.querySelector("#sort-order").dispatchEvent(new window.Event("change", { bubbles: true }));
    const headings = [...document.querySelectorAll(".tab-group-title")].map((node) => node.textContent);
    assert.equal(1, headings.filter((name) => name === "same.test").length);
    const display = [...document.querySelectorAll('#tabs input[data-tab-id]')].map((input) => Number(input.dataset.tabId));
    document.querySelector('#tabs button[data-action="toggle-group"]').click();
    assert.isTrue(document.querySelectorAll('#tabs input[data-tab-id]').length < display.length);
    document.querySelector("#select-all").click();
    const chosen = [...document.querySelectorAll('#selected-tabs button[data-remove-tab-id]')].map((button) => Number(button.dataset.removeTabId));
    assert.equal(display, chosen);
    assert.equal({ gets: 0, frames: 0 }, page.calls());
    const removes = document.querySelectorAll('#selected-tabs button[data-remove-tab-id]');
    removes[0].focus(); removes[0].click();
    assert.equal(chosen[1], Number(document.activeElement.dataset.removeTabId));
  });

  should("窗口摘要、网站标识、路径和状态计数来自可见标签并随事件更新", async () => {
    const page = await makePage();
    Object.assign(page.values[0], { active: true, pinned: true, audible: true });
    page.events.onUpdated.emit(1, { pinned: true, audible: true }, { ...page.values[0] });
    await waitForRefresh();
    const summary = document.querySelector("#window-summary").textContent;
    assert.isTrue(summary.includes("tabManageCurrentWindow"));
    assert.isFalse(summary.includes("一"));
    assert.isFalse(summary.includes("private-title"));
    assert.equal(" · Active tab: 一", document.querySelector('.tab-group-header[data-grouping="window"] .tab-group-subtitle').textContent);
    assert.isTrue(document.querySelector('[data-status="pinned"]').textContent.endsWith("1"));
    assert.isTrue(document.querySelector('[data-status="audible"]').textContent.endsWith("1"));
    const row = document.querySelector('#tabs li[data-tab-id="1"]');
    assert.equal("S", row.querySelector(".tab-site-mark").textContent);
    assert.isTrue(Boolean(row.querySelector('.tab-badge[data-type="pinned"]')));
    assert.isTrue(Boolean(row.querySelector('.tab-badge[data-type="playing"]')));
    document.querySelector("#group-site").click();
    assert.equal(":8443/a", row.querySelector(".tab-row-url").textContent);
    assert.equal("S", document.querySelector('.tab-group-header[data-grouping="site"] .tab-site-mark').textContent);
    page.values[0].pinned = false;
    page.events.onUpdated.emit(1, { pinned: false }, { ...page.values[0] });
    await waitForRefresh();
    assert.isTrue(document.querySelector('[data-status="pinned"]').textContent.endsWith("0"));
  });

  should("可选数量、重复组和折叠选中项来自实际筛选，筛选外不冒充折叠组", async () => {
    const messages = {
      tabManageCurrentWindow: { message: "当前窗口" }, tabManageWindowNumber: { message: "窗口 {number}" },
      tabManageAllWindows: { message: "全部窗口 · {count} 页" }, tabManagePageCountCompact: { message: "{count} 页" },
      tabManageEligibleCount: { message: "可选 {count} 页" }, tabManageDuplicates: { message: "重复" },
      tabManageDuplicateGroupCount: { message: "{count} 组" }, tabManageGroupCount: { message: "已选 {selected} / {count} 页" },
      tabManageGroupSelectedPart: { message: "已选 {count}" },
      tabManageSelectedCountCompact: { message: "已选 {count} 页" },
      tabManageSelectionSummary: { message: "已选 {selected} 页 · 当前匹配 {matching} 页 · 筛选外 {outside} 页" },
      tabManageCollapsedSelectionCount: { message: "含折叠组 {count} 页" },
      tabManageGroupCollapsed: { message: "组已折叠" }, tabManageOutsideFilter: { message: "筛选外" },
      tabManageSelectedList: { message: "已选清单" },
    };
    const page = await makePage({ messages, extraTabs: [
      { id: 10, windowId: 1, incognito: false, index: 2, status: "complete", title: "副本甲", url: "https://same.test:8443/a" },
      { id: 11, windowId: 2, incognito: false, index: 2, status: "complete", title: "副本乙", url: "https://same.test:8443/a" },
      { id: 12, windowId: 1, incognito: false, index: 3, status: "complete", title: "设置", url: "chrome://settings/" },
    ] });
    assert.equal("可选 5 页", document.querySelector("#eligible-count").textContent);
    assert.equal("重复 1 组", document.querySelector("#view-duplicates").textContent);
    assert.equal("已选清单", document.querySelector("#selected-tabs-title").textContent);
    document.querySelector("#view-duplicates").click();
    assert.equal("可选 3 页", document.querySelector("#eligible-count").textContent);
    document.querySelector("#view-all").click();
    document.querySelector("#group-site").click();
    for (const id of [3, 2, 1]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    const toggle = document.querySelector('#tabs button[data-group-key="site:same.test"]');
    toggle.click();
    const heading = toggle.closest(".tab-group-header");
    assert.equal("已选 2 / 4 页", heading.querySelector(".tab-group-count").textContent);
    assert.equal("已选 2", heading.querySelector(".tab-group-selected-count").textContent);
    assert.equal("#01 #03", heading.querySelector(".tab-group-selected-order").textContent);
    assert.isTrue(document.querySelector("#selection-summary").textContent.includes("含折叠组 2 页"));
    assert.isTrue(document.querySelector("#selection-summary .selection-folded").textContent.includes("含折叠组 2 页"));
    const selectedRow = (id) => document.querySelector(`#selected-tabs button[data-remove-tab-id="${id}"]`).closest("li");
    assert.isTrue(selectedRow(3).textContent.includes("组已折叠"));
    assert.isTrue(selectedRow(1).textContent.includes("组已折叠"));
    assert.isFalse(selectedRow(2).textContent.includes("组已折叠"));
    const query = document.querySelector("#query");
    query.value = "一"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.isTrue(document.querySelector("#selection-summary").textContent.includes("筛选外 2 页"));
    assert.isTrue(document.querySelector("#selection-summary").textContent.includes("含折叠组 1 页"));
    assert.isTrue(selectedRow(3).textContent.includes("筛选外"));
    assert.isFalse(selectedRow(3).textContent.includes("组已折叠"));
    assert.isTrue(selectedRow(1).textContent.includes("组已折叠"));
    assert.equal("#03", document.querySelector('#tabs button[data-group-key="site:same.test"]').closest(".tab-group-header").querySelector(".tab-group-selected-order").textContent);
    query.value = "other.test"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal("可选 1 页", document.querySelector("#eligible-count").textContent);
    assert.isTrue(document.querySelector("#selection-summary").textContent.includes("筛选外 2 页"));
    assert.isFalse(document.querySelector("#selection-summary").textContent.includes("含折叠组"));
    assert.isTrue(selectedRow(3).textContent.includes("筛选外"));
    assert.isFalse(selectedRow(3).textContent.includes("组已折叠"));
    query.value = ""; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal("#01 #03", document.querySelector('#tabs button[data-group-key="site:same.test"]').closest(".tab-group-header").querySelector(".tab-group-selected-order").textContent);
    assert.equal(["3", "2", "1"], [...document.querySelectorAll("#selected-tabs button")].map((button) => button.dataset.removeTabId));
    assert.equal({ gets: 0, frames: 0 }, page.calls());
    page.events.onRemoved.emit(page.own.id);
    assert.isTrue(document.querySelector("#eligible-count").hidden);
    assert.equal("", document.querySelector("#eligible-count").textContent);
  });

  should("复制按钮展示默认范围中的安全数量和格式，窄窗收起仍保留主操作", async () => {
    stub(chrome.storage.local, "get", () => Promise.resolve({}));
    stub(chrome.storage.local, "set", () => Promise.resolve());
    const messages = {
      tabManageCopyCountFormat: { message: "COPY {count} {format}" },
      tabManageReviewCountFormat: { message: "REVIEW {count} {format}" },
      tabManageCopyMatchingCountFormat: { message: "MATCH {count} {format}" },
      tabManageReviewMatchingCountFormat: { message: "REVIEW MATCH {count} {format}" },
      tabManageFormatTitle: { message: "TITLE" },
    };
    await makePage({ viewportWidth: 390, messages, extraTabs: [{
      id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "签名链接",
      url: "https://example.test/download?X-Amz-Signature=FAKE-SIGNATURE",
    }] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    const copy = document.querySelector("#copy-tab-links");
    assert.equal("COPY 1 TITLE", copy.textContent);
    assert.isTrue(document.querySelector("#selected-body").hidden);
    assert.isFalse(document.querySelector("#selected-body").contains(copy));
    document.querySelector('#tabs input[data-tab-id="10"]').click();
    assert.equal("REVIEW 1 TITLE", copy.textContent);
    assert.equal(["#01", "#02"], [...document.querySelectorAll("#selected-tabs .selected-number")].map((node) => node.textContent));
    const query = document.querySelector("#query");
    query.value = "same.test"; query.dispatchEvent(new globalThis.window.Event("input", { bubbles: true }));
    assert.equal("MATCH 1 TITLE", copy.textContent);
    assert.isTrue(document.querySelector("#selected-tabs").textContent.includes("tabManageOutsideFilter"));
    document.querySelector('#copy-formats [data-format="markdown"]').click();
    assert.equal("MATCH 1 Markdown", copy.textContent);
  });

  should("网站筛选弹层可搜索真实域名，选择与退出都保留焦点和已选项", async () => {
    await makePage();
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    const picker = document.querySelector("#site-picker"), trigger = picker.querySelector("summary");
    const query = document.querySelector("#site-filter-query"), select = document.querySelector("#site-filter");
    trigger.click();
    await waitForToggle();
    assert.isTrue(picker.open);
    assert.equal(query, document.activeElement);
    query.value = "other"; query.dispatchEvent(new globalThis.window.Event("input", { bubbles: true }));
    assert.isFalse(Boolean(select.querySelector('[data-value="same.test"]')));
    assert.isTrue(Boolean(select.querySelector('[data-value="other.test"]')));
    assert.equal("listbox", select.getAttribute("role"));
    assert.equal("1", select.querySelector('[data-value="other.test"] .site-option-count').textContent);
    assert.equal(select.querySelector('[aria-selected="true"]').id, select.getAttribute("aria-activedescendant"));
    query.dispatchEvent(new globalThis.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert.equal(select, document.activeElement);
    select.dispatchEvent(new globalThis.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.isFalse(picker.open);
    assert.equal(trigger, document.activeElement);
    assert.equal("other.test", document.querySelector("#site-filter-label").textContent);
    assert.equal(1, document.querySelectorAll("#selected-tabs li").length);
    assert.isTrue(document.querySelector("#selected-tabs").textContent.includes("tabManageOutsideFilter"));
    trigger.click();
    await waitForToggle();
    query.dispatchEvent(new globalThis.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.isFalse(picker.open);
    assert.equal(trigger, document.activeElement);
    document.querySelector("#clear-filters").click();
    assert.equal(document.querySelector("#query"), document.activeElement);
    assert.equal(1, document.querySelectorAll("#selected-tabs li").length);
  });

  should("网站筛选无结果不会错误应用，Esc 恢复原筛选和焦点", async () => {
    await makePage();
    const picker = document.querySelector("#site-picker"), trigger = picker.querySelector("summary");
    const query = document.querySelector("#site-filter-query"), list = document.querySelector("#site-filter");
    trigger.click(); await waitForToggle();
    query.value = "no-such-website"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(0, list.querySelectorAll('[role="option"]').length);
    assert.isFalse(document.querySelector("#site-filter-empty").hidden);
    query.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.isTrue(picker.open);
    query.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.isFalse(picker.open);
    assert.equal(trigger, document.activeElement);
    assert.equal(3, document.querySelectorAll("#tabs .tab-row").length);
    await waitForToggle();
  });

  should("网站列表方向键连续移动不应用，回车确认，Esc 取消，鼠标可单击应用", async () => {
    await makePage();
    const picker = document.querySelector("#site-picker"), trigger = picker.querySelector("summary");
    const select = document.querySelector("#site-filter"), query = document.querySelector("#query");
    const key = (value) => select.dispatchEvent(new globalThis.window.KeyboardEvent("keydown", { key: value, bubbles: true }));
    const selectedValue = () => select.querySelector('[aria-selected="true"]')?.dataset.value;
    trigger.click(); await waitForToggle(); select.focus();
    select.dispatchEvent(new globalThis.window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
    assert.isTrue(picker.open);
    key("End"); key("ArrowUp");
    assert.isTrue(picker.open);
    assert.equal("same.test", selectedValue());
    assert.equal(3, document.querySelectorAll("#tabs .tab-row").length);
    query.dispatchEvent(new globalThis.window.Event("input", { bubbles: true }));
    assert.equal("same.test", selectedValue());
    assert.equal(3, document.querySelectorAll("#tabs .tab-row").length);
    key("Enter");
    assert.isFalse(picker.open);
    assert.equal(trigger, document.activeElement);
    assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
    assert.equal(2, document.querySelectorAll("#tabs .tab-row").length);

    trigger.click(); await waitForToggle(); select.focus();
    key("End"); key("Escape");
    assert.isFalse(picker.open);
    assert.equal("same.test", selectedValue());
    assert.equal(trigger, document.activeElement);
    assert.equal(2, document.querySelectorAll("#tabs .tab-row").length);

    trigger.click(); await waitForToggle(); select.focus();
    select.querySelector('[data-value="other.test"]').click();
    assert.isFalse(picker.open);
    assert.equal(trigger, document.activeElement);
    assert.equal("other.test", document.querySelector("#site-filter-label").textContent);
    assert.equal(1, document.querySelectorAll("#tabs .tab-row").length);
  });

  should("桌面首选展开，收起释放清单并保留焦点，可从列表重新打开", async () => {
    await makePage({ viewportWidth: 1200 });
    const first = document.querySelector('#tabs input[data-tab-id="1"]');
    const panel = document.querySelector("#selected-panel"), body = document.querySelector("#selected-body");
    const toggle = document.querySelector("#toggle-selected"), show = document.querySelector("#show-selected");
    first.focus(); first.click();
    assert.equal(first, document.activeElement);
    assert.isFalse(panel.hidden);
    assert.isFalse(body.hidden);
    assert.equal("false", panel.dataset.collapsed);
    assert.equal("true", toggle.getAttribute("aria-expanded"));
    assert.isTrue(document.querySelector(".tab-list-selection-bar").contains(show));
    assert.isFalse(show.hidden);
    toggle.focus(); toggle.click();
    assert.equal(toggle, document.activeElement);
    assert.isTrue(body.hidden);
    assert.equal("true", panel.dataset.collapsed);
    assert.equal("false", toggle.getAttribute("aria-expanded"));
    show.focus(); show.click();
    assert.equal(toggle, document.activeElement);
    assert.isFalse(body.hidden);
    assert.equal("true", toggle.getAttribute("aria-expanded"));
    toggle.click();
    document.querySelector("#clear-selection").click();
    assert.isTrue(panel.hidden);
    assert.isTrue(show.hidden);
    first.focus(); first.click();
    assert.isFalse(body.hidden);
    assert.equal(first, document.activeElement);
  });

  should("窄窗首选只显示底栏，展开和收起保持焦点，仍保留单行及批量入口", async () => {
    const runs = [];
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    await makePage({ viewportWidth: 390, createLinkCopy(options) {
      return { invalidate() {}, destroy() {}, async run(args) { runs.push({ scope: options.scope, ...args }); return { status: "copied" }; } };
    } });
    const first = document.querySelector('#tabs input[data-tab-id="1"]');
    const second = document.querySelector('#tabs input[data-tab-id="2"]');
    const main = document.querySelector(".tab-list-main"), panel = document.querySelector("#selected-panel");
    const body = document.querySelector("#selected-body"), toggle = document.querySelector("#toggle-selected");
    main.scrollTop = 120;
    first.focus(); first.click();
    assert.equal(first, document.activeElement);
    assert.equal(120, main.scrollTop);
    assert.isFalse(panel.hidden);
    assert.isTrue(body.hidden);
    assert.equal("false", toggle.getAttribute("aria-expanded"));
    second.focus(); second.click();
    assert.equal(second, document.activeElement);
    assert.isTrue(body.hidden);
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    toggle.focus(); toggle.click();
    assert.equal(toggle, document.activeElement);
    assert.isFalse(body.hidden);
    assert.isFalse(document.querySelector("#copy-tab-links").disabled);
    assert.isFalse(document.querySelector("#search-selected-tabs").disabled);
    assert.isFalse(document.querySelector("#convert-selected-tabs").disabled);
    const rows = [...document.querySelectorAll("#tabs .tab-row")];
    for (const row of rows) {
      assert.isTrue(main.contains(row.querySelector("summary")));
      const menu = openRowMenu(row);
      assert.equal(3, menu.querySelectorAll(".tab-row-menu button:not(:disabled)").length);
      menu.querySelector("summary").click();
      await waitForToggle();
      assert.isFalse(menu.open);
      assert.equal(0, menu.querySelectorAll(".tab-row-menu button").length);
    }
    for (const format of ["url", "title", "markdown"]) {
      const menu = openRowMenu(rows[0]);
      menu.querySelector(`[data-action="copy-${format}"]`).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.isFalse(menu.open);
    }
    document.querySelector("#copy-tab-links").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(["single:url", "single:title", "single:markdown", "batch:title"], runs.map((run) => `${run.scope}:${run.format}`));
    assert.equal(["https://same.test:8443/a", "https://other.test/b"], runs[3].items.map((item) => item.url));
    toggle.click();
    assert.equal(toggle, document.activeElement);
    assert.isTrue(body.hidden);
    document.querySelector("#clear-selected-panel").focus();
    document.querySelector("#clear-selected-panel").click();
    assert.equal(document.querySelector("#clear-selection"), document.activeElement);
    first.focus(); first.click();
    assert.isTrue(body.hidden);
    assert.equal(first, document.activeElement);
  });

  should("关闭的行菜单不预建按钮，打开、关闭与重开保持原生控件和全部动作", async () => {
    const extraTabs = Array.from({ length: 46 }, (_, index) => ({
      id: 10 + index, windowId: 1, incognito: false, index: 3 + index, status: "complete",
      title: `条目 ${index}`, url: `https://example.test/${index}`,
    }));
    extraTabs.push({ id: 70, windowId: 1, incognito: false, index: 50, status: "complete", title: "设置", url: "chrome://settings/" });
    await makePage({ extraTabs });
    const rows = [...document.querySelectorAll("#tabs .tab-row")];
    assert.equal(50, rows.length);
    assert.equal(50, document.querySelectorAll("#tabs .tab-row > details > summary").length);
    assert.equal(0, document.querySelectorAll("#tabs .tab-row-menu").length);
    const first = document.querySelector('#tabs li[data-tab-id="1"]');
    const second = document.querySelector('#tabs li[data-tab-id="2"]');
    const firstMenu = openRowMenu(first), secondMenu = openRowMenu(second);
    const summary = firstMenu.querySelector("summary");
    summary.focus();
    assert.equal(summary, document.activeElement);
    assert.isTrue(summary.getAttribute("aria-label").includes("一"));
    assert.equal(["copy-url", "copy-title", "copy-markdown"], [...firstMenu.querySelectorAll(".tab-row-menu button")].map((button) => button.dataset.action));
    assert.equal(["1", "1", "1"], [...firstMenu.querySelectorAll(".tab-row-menu button")].map((button) => button.dataset.tabId));
    assert.equal(6, document.querySelectorAll("#tabs .tab-row-menu button").length);
    const firstButtons = [...firstMenu.querySelectorAll(".tab-row-menu button")];
    summary.click();
    await waitForToggle();
    assert.isFalse(firstMenu.open);
    assert.equal(0, firstMenu.querySelectorAll(".tab-row-menu button").length);
    assert.isTrue(secondMenu.open);
    assert.equal(3, secondMenu.querySelectorAll(".tab-row-menu button:not(:disabled)").length);
    openRowMenu(first);
    assert.isFalse(firstMenu.querySelector(".tab-row-menu button") === firstButtons[0]);
    assert.equal(3, firstMenu.querySelectorAll(".tab-row-menu button:not(:disabled)").length);
    const restricted = openRowMenu(document.querySelector('#tabs li[data-tab-id="70"]'));
    assert.equal(3, restricted.querySelectorAll(".tab-row-menu button:disabled").length);
  });

  should("打开菜单后筛选、滚动和恢复行仍保留原焦点、目标与三种复制", async () => {
    const runs = [];
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    const page = await makePage({ viewportWidth: 390, createLinkCopy(options) {
      return { invalidate() {}, destroy() {}, async run(args) { runs.push({ scope: options.scope, ...args }); return { status: "copied" }; } };
    } });
    const first = document.querySelector('#tabs li[data-tab-id="1"]');
    const second = document.querySelector('#tabs li[data-tab-id="2"]');
    const firstMenu = openRowMenu(first), secondMenu = openRowMenu(second);
    const summary = firstMenu.querySelector("summary"), main = document.querySelector(".tab-list-main");
    main.scrollTop = 120; summary.focus();
    const query = document.querySelector("#query");
    query.value = "same.test"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(summary, document.activeElement);
    assert.equal(120, main.scrollTop);
    assert.isTrue(firstMenu.open);
    assert.isFalse(second.isConnected);
    query.value = ""; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(second, document.querySelector('#tabs li[data-tab-id="2"]'));
    assert.equal(summary, document.activeElement);
    assert.equal(120, main.scrollTop);
    assert.isTrue(secondMenu.open);
    assert.equal(3, secondMenu.querySelectorAll(".tab-row-menu button:not(:disabled)").length);
    const group = document.querySelector('#tabs button[data-action="toggle-group"][data-group-key="window:1"]');
    group.focus(); group.click();
    assert.equal(group, document.activeElement);
    assert.isFalse(second.isConnected);
    group.click();
    assert.equal(second, document.querySelector('#tabs li[data-tab-id="2"]'));
    assert.isTrue(secondMenu.open);
    assert.equal(3, secondMenu.querySelectorAll(".tab-row-menu button:not(:disabled)").length);
    secondMenu.querySelector('[data-action="copy-markdown"]').click();
    await waitForToggle();
    assert.equal(1, runs.length);
    assert.equal("single", runs[0].scope);
    assert.equal("markdown", runs[0].format);
    assert.equal(["https://other.test/b"], runs[0].items.map((item) => item.url));
    assert.isFalse(secondMenu.open);
    assert.equal(0, page.calls().frames);
  });

  should("打开菜单的来源失效时立即移除旧行，恢复后只复制新来源", async () => {
    const runs = [];
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    const page = await makePage({ createLinkCopy(options) {
      return { invalidate() {}, destroy() {}, async run(args) { runs.push({ scope: options.scope, ...args }); return { status: "copied" }; } };
    } });
    const oldRow = document.querySelector('#tabs li[data-tab-id="1"]');
    const oldMenu = openRowMenu(oldRow), oldCopy = oldMenu.querySelector('[data-action="copy-url"]');
    page.navigation.onBeforeNavigate.emit({ tabId: 1, frameId: 0, url: "https://new.example/fresh" });
    assert.isFalse(oldRow.isConnected);
    assert.isFalse(document.documentElement.outerHTML.includes("same.test:8443/a"));
    oldCopy.click();
    assert.equal(0, runs.length);
    Object.assign(page.values[0], { url: "https://new.example/fresh", title: "新页面", status: "complete" });
    await waitForRefresh();
    const newRow = document.querySelector('#tabs li[data-tab-id="1"]');
    assert.isTrue(Boolean(newRow));
    assert.isFalse(newRow === oldRow);
    assert.equal(0, newRow.querySelectorAll(".tab-row-menu button").length);
    const newMenu = openRowMenu(newRow);
    assert.isTrue(newMenu.querySelector("summary").getAttribute("aria-label").includes("新页面"));
    newMenu.querySelector('[data-action="copy-url"]').click();
    await waitForToggle();
    assert.equal(1, runs.length);
    assert.equal(["https://new.example/fresh"], runs[0].items.map((item) => item.url));
  });

  should("异步复制时关掉并重开菜单，旧按钮完成后不能关闭新菜单", async () => {
    let release, runs = 0;
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, run() {
        runs++;
        return runs === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve({ status: "copied" });
      } };
    } });
    const row = document.querySelector('#tabs li[data-tab-id="1"]');
    const details = openRowMenu(row), summary = details.querySelector("summary");
    const oldCopy = details.querySelector('[data-action="copy-url"]');
    oldCopy.click();
    assert.equal(1, runs);
    assert.isTrue(Boolean(release));
    summary.click();
    await waitForToggle();
    assert.isFalse(details.open);
    assert.isFalse(oldCopy.isConnected);
    openRowMenu(row);
    const newCopy = details.querySelector('[data-action="copy-url"]');
    assert.isFalse(newCopy === oldCopy);
    release({ status: "copied" });
    await waitForToggle();
    assert.isTrue(details.open);
    assert.equal(3, details.querySelectorAll(".tab-row-menu button:not(:disabled)").length);
    newCopy.click();
    await waitForToggle();
    assert.equal(2, runs);
    assert.isFalse(details.open);
  });

  should("筛选移除的行在复制完成后关闭，恢复时不遗留关闭菜单的按钮", async () => {
    let release;
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, run() { return new Promise((resolve) => { release = resolve; }); } };
    } });
    const row = document.querySelector('#tabs li[data-tab-id="2"]');
    const details = openRowMenu(row);
    details.querySelector('[data-action="copy-url"]').click();
    assert.isTrue(Boolean(release));
    const query = document.querySelector("#query");
    query.value = "same.test"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.isFalse(row.isConnected);
    release({ status: "copied" });
    await waitForToggle();
    assert.isFalse(details.open);
    query.value = ""; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(row, document.querySelector('#tabs li[data-tab-id="2"]'));
    assert.equal(0, details.querySelectorAll(".tab-row-menu button").length);
    openRowMenu(row);
    assert.equal(["2", "2", "2"], [...details.querySelectorAll(".tab-row-menu button")].map((button) => button.dataset.tabId));
  });

  should("单行复制成功关闭菜单时，将仍在按钮上的焦点返回对应行入口", async () => {
    const writes = [];
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    mockClipboard({ async writeText(value) { writes.push(value); } });
    await makePage({ viewportWidth: 390 });
    document.hasFocus = () => true;
    const row = document.querySelector('#tabs li[data-tab-id="1"]');
    const main = document.querySelector(".tab-list-main");
    for (const format of ["url", "title"]) {
      const details = openRowMenu(row), summary = details.querySelector("summary");
      const button = details.querySelector(`[data-action="copy-${format}"]`);
      main.scrollTop = 120; button.focus();
      assert.equal(button, document.activeElement);
      if (format === "url") button.click();
      else button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, button: 0 }));
      await waitForRefresh();
      assert.isFalse(details.open);
      assert.equal(summary, document.activeElement);
      assert.equal(120, main.scrollTop);
      assert.equal(0, details.querySelectorAll(".tab-row-menu button").length);
    }
    assert.equal(["https://same.test:8443/a", "一\nhttps://same.test:8443/a"], writes);
  });

  should("批量复制成功只显示一个轻提示，保留选择且不在列表上方重复插入状态", async () => {
    const writes = [];
    mockClipboard({ async writeText(value) { writes.push(value); } });
    await makePage();
    document.hasFocus = () => true;
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#copy-tab-links").click();
    await waitForRefresh();
    assert.equal(1, writes.length);
    assert.equal(1, document.querySelectorAll(".bt-link-copy__toast:not([hidden])").length);
    assert.equal("", document.querySelector("#tab-list-status").textContent);
    assert.equal(1, document.querySelectorAll("#selected-tabs li").length);
  });

  should("菜单关闭的迟到事件只读取所属文档，外部文档已撤销时不抛异常", async () => {
    await makePage();
    const ownerDocument = document, errors = [];
    ownerDocument.defaultView.addEventListener("error", (event) => {
      errors.push(String(event.error)); event.preventDefault();
    });
    const details = openRowMenu(ownerDocument.querySelector('#tabs li[data-tab-id="1"]'));
    const summary = details.querySelector("summary"), button = details.querySelector('[data-action="copy-url"]');
    button.focus();
    details.open = false;
    try {
      globalThis.document = undefined;
      await waitForToggle();
      assert.equal([], errors);
      assert.equal(summary, ownerDocument.activeElement);
      assert.equal(0, details.querySelectorAll(".tab-row-menu button").length);
    } finally {
      globalThis.document = ownerDocument;
    }
  });

  should("单行复制等待期间用户把焦点移到别处，完成时不夺回", async () => {
    let release;
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, run() { return new Promise((resolve) => { release = resolve; }); } };
    } });
    const details = openRowMenu(document.querySelector('#tabs li[data-tab-id="1"]'));
    const button = details.querySelector('[data-action="copy-url"]');
    button.focus(); button.click();
    assert.isTrue(Boolean(release));
    const query = document.querySelector("#query");
    query.focus();
    release({ status: "copied" });
    await waitForToggle();
    assert.isFalse(details.open);
    assert.equal(query, document.activeElement);
  });

  should("单行风险链接进入预览后，菜单关闭不抢走预览面板焦点", async () => {
    const writes = [];
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    mockClipboard({ async writeText(value) { writes.push(value); } });
    await makePage({ extraTabs: [{ id: 10, windowId: 1, incognito: false, index: 3, status: "complete",
      title: "预览链接", url: "https://user:password@review.example/article" }] });
    document.hasFocus = () => true;
    const details = openRowMenu(document.querySelector('#tabs li[data-tab-id="10"]'));
    const button = details.querySelector('[data-action="copy-url"]');
    button.focus(); button.click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(Boolean(dialog));
    assert.isFalse(details.open);
    assert.equal(dialog.querySelector('[data-action="close"]'), document.activeElement);
    assert.equal(0, writes.length);
    assert.isFalse(document.documentElement.outerHTML.includes("user:password"));
  });

  should("自动布局随断点变化，手动调整后保持状态，清空后恢复默认", async () => {
    const page = await makePage({ viewportWidth: 1200 });
    const first = document.querySelector('#tabs input[data-tab-id="1"]');
    const body = document.querySelector("#selected-body"), toggle = document.querySelector("#toggle-selected");
    first.click();
    assert.isFalse(body.hidden);
    page.setViewportWidth(390);
    assert.isTrue(body.hidden);
    toggle.focus(); toggle.click();
    assert.isFalse(body.hidden);
    page.setViewportWidth(1200); page.setViewportWidth(390);
    assert.isFalse(body.hidden);
    assert.equal(toggle, document.activeElement);
    document.querySelector("#clear-selection").click();
    first.click();
    assert.isTrue(body.hidden);
    page.setViewportWidth(1200);
    assert.isFalse(body.hidden);
  });

  should("选择与收起时恢复指针按下前的文档和列表滚动位置", async () => {
    await makePage({ viewportWidth: 1200 });
    const root = document.documentElement, main = document.querySelector(".tab-list-main");
    const panel = document.querySelector("#selected-panel"), body = document.querySelector("#selected-body");
    const first = document.querySelector('#tabs input[data-tab-id="1"]');
    const toggle = document.querySelector("#toggle-selected");
    const hidden = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, "hidden");
    Object.defineProperty(document, "scrollingElement", { configurable: true, value: root });
    for (const node of [panel, body]) Object.defineProperty(node, "hidden", {
      configurable: true,
      get() { return hidden.get.call(this); },
      set(value) { hidden.set.call(this, value); root.scrollTop = 463; main.scrollTop = 122; },
    });
    root.scrollTop = 461; main.scrollTop = 120;
    first.focus(); first.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    root.scrollTop = 462; main.scrollTop = 121;
    first.click();
    assert.equal(461, root.scrollTop);
    assert.equal(120, main.scrollTop);
    assert.equal(first, document.activeElement);
    assert.isTrue(first.checked);
    toggle.focus(); toggle.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    root.scrollTop = 462; main.scrollTop = 121;
    toggle.click();
    assert.equal(461, root.scrollTop);
    assert.equal(120, main.scrollTop);
    assert.equal(toggle, document.activeElement);
    assert.isTrue(body.hidden);
  });

  should("断点切换收起清单时保留主操作焦点，并将隐藏控件的焦点移到展开入口", async () => {
    const page = await makePage({ viewportWidth: 1200 });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    const action = document.querySelector("#copy-tab-links"), body = document.querySelector("#selected-body");
    const preview = document.querySelector("#preview-tab-links"), toggle = document.querySelector("#toggle-selected");
    action.focus(); page.setViewportWidth(390);
    assert.equal(action, document.activeElement);
    assert.isTrue(body.hidden);
    page.setViewportWidth(1200);
    assert.isFalse(body.hidden);
    preview.focus(); page.setViewportWidth(390);
    assert.isTrue(body.hidden);
    assert.equal(toggle, document.activeElement);
    page.setViewportWidth(1200);
    document.querySelector('#selected-tabs button[data-remove-tab-id="1"]').focus();
    page.setViewportWidth(390);
    assert.isTrue(body.hidden);
    assert.equal(toggle, document.activeElement);
    toggle.click();
    page.setViewportWidth(1200); page.setViewportWidth(390);
    assert.isFalse(body.hidden);
    assert.equal(toggle, document.activeElement);
  });

  for (const language of ["en", "es", "ja", "zh_CN", "zh_TW"]) {
    should(`窄窗保留 ${language} 文案与展开控件`, async () => {
      const messages = JSON.parse(await Deno.readTextFile(`_locales/${language}/messages.json`));
      await makePage({ viewportWidth: 316, messages });
      const first = document.querySelector('#tabs input[data-tab-id="1"]');
      const toggle = document.querySelector("#toggle-selected");
      first.focus(); first.click();
      assert.equal(messages.tabManageViewList.message, toggle.textContent);
      assert.equal(messages.tabManageShowSelected.message, document.querySelector("#show-selected").textContent);
      assert.equal(messages.tabManageClearSelection.message, document.querySelector("#clear-selected-panel").textContent);
      assert.equal(first, document.activeElement);
      toggle.focus(); toggle.click();
      assert.equal(messages.tabManageCollapse.message, toggle.textContent);
      assert.equal(toggle, document.activeElement);
      assert.isFalse(document.querySelector("#selected-body").hidden);
    });
  }

  should("窄窗折叠底栏单独显示数量、跳过摘要与查看清单，展开后恢复完整说明", async () => {
    const messages = JSON.parse(await Deno.readTextFile("_locales/zh_CN/messages.json"));
    await makePage({ viewportWidth: 760, messages, extraTabs: [{ id: 10, windowId: 1, incognito: false,
      index: 4, status: "complete", title: "受保护模拟项", url: "https://files.example/download?X-Amz-Algorithm=FAKE-ALGORITHM&X-Amz-Signature=FAKE-SIGNATURE" }] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#tabs input[data-tab-id="10"]').click();
    const toggle = document.querySelector("#toggle-selected"), summary = document.querySelector("#selected-copy-summary");
    assert.equal("已选 2 页", document.querySelector("#selected-tabs-count").textContent);
    assert.equal("1 可复制 · 1 已排除", summary.textContent);
    assert.equal("查看清单", toggle.textContent);
    assert.equal("纯文本链接", document.querySelector(".tab-list-copy-header span").textContent);
    toggle.click();
    assert.equal("已选 2 页 · 1 可复制 · 1 已排除", summary.textContent);
    assert.equal("收起", toggle.textContent);
    toggle.click();
    assert.equal("1 可复制 · 1 已排除", summary.textContent);
  });

  should("长标题、窗口摘要和地址保留安全文本，布局规则允许收缩与滚动", async () => {
    const title = `长标题${"VeryLongUnbrokenTitle".repeat(30)}`;
    const url = `https://long.example/${"verylongpath".repeat(60)}`;
    await makePage({ viewportWidth: 316, extraTabs: [{ id: 10, windowId: 1, incognito: false, index: 10,
      status: "complete", active: true, title, url }] });
    const row = document.querySelector('#tabs li[data-tab-id="10"]');
    assert.equal(title, row.querySelector('[data-action="activate"]').textContent);
    assert.equal(url, row.querySelector(".tab-row-url").textContent);
    assert.isFalse(document.querySelector("#window-scope").textContent.includes(title));
    assert.isFalse(document.querySelector("#window-summary").textContent.includes(title));
    assert.equal(` · Active tab: ${title}`, document.querySelector('.tab-group-header[data-grouping="window"] .tab-group-subtitle').textContent);
    row.querySelector("input").click();
    assert.isTrue(document.querySelector("#selected-tabs strong").textContent.includes(title));

    const style = document.createElement("style");
    style.textContent = await Deno.readTextFile("pages/tab_list/tab_list.css");
    document.head.append(style);
    const rules = [...style.sheet.cssRules];
    const rule = (list, selector) => list.find((item) => item.selectorText === selector);
    const mobile = rules.find((item) => item.conditionText === "(max-width: 800px)");
    const barActions = rule(rules, "#clear-filters, #invert-selection, #clear-selection, #show-selected");
    assert.equal("0", barActions.style.border);
    assert.equal("visible", rule(rules, "#tabs").style.overflow);
    assert.equal("anywhere", rule(rules, ".selected-copy").style.getPropertyValue("overflow-wrap"));
    assert.equal("0", rule(rules, ".tab-row-main").style.getPropertyValue("min-width"));
    assert.equal("ellipsis", rule(rules, "#window-scope").style.getPropertyValue("text-overflow"));
    assert.equal("auto", rule(rules, "#selected-body").style.getPropertyValue("overflow-y"));
    assert.equal("column", rule([...mobile.cssRules], ".tab-list-shell").style.getPropertyValue("flex-direction"));
    assert.equal("auto", rule([...mobile.cssRules], ".tab-list-main").style.overflow);
    const mobilePanel = rule([...mobile.cssRules], '.tab-list-selected-panel, .tab-list-selected-panel[data-collapsed="true"]');
    assert.equal("relative", mobilePanel.style.position);
  });

  should("无关事件不废弃预览，不可见来源保留失效对话框，同址导航使选择失效", async () => {
    const page = await makePage();
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(Boolean(dialog));
    assert.isTrue(dialog.textContent.includes("same.test"));
    page.values[1].title = "未选页变化";
    page.events.onUpdated.emit(2, { title: "未选页变化" }, { ...page.values[1] });
    await waitForRefresh();
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.textContent.includes("same.test"));
    page.values[0].hidden = true;
    page.events.onUpdated.emit(1, { hidden: true }, { ...page.values[0] });
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.textContent.includes("复制时跳过 1"));
    assert.isTrue(dialog.querySelector('[data-action="copy"]').hidden);
    assert.isFalse(document.body.textContent.includes("same.test:8443/a"));
    assert.isFalse(Boolean(document.querySelector('#selected-tabs button[data-remove-tab-id="1"]')));
    document.querySelector('#tabs input[data-tab-id="2"]').click();
    page.navigation.onBeforeNavigate.emit({ tabId: 2, frameId: 0, url: page.values[1].url });
    assert.isTrue(Boolean(document.querySelector('#selected-tabs li[data-excluded="true"] .selected-reason:not([hidden])')));
    assert.isFalse(document.querySelector("#selected-tabs").textContent.includes("未选页变化"));
  });

  should("六页预览中隐藏和关闭两页后原位失效，重新核实后须明确复制剩余四页", async () => {
    const extraTabs = [
      { id: 10, windowId: 1, incognito: false, index: 2, status: "complete", title: "隐藏假标题", url: "https://hidden.example/fixture-hidden" },
      { id: 11, windowId: 1, incognito: false, index: 3, status: "complete", title: "关闭假标题", url: "https://closed.example/fixture-closed" },
      { id: 12, windowId: 1, incognito: false, index: 4, status: "complete", title: "保留页", url: "https://keep.example/path" },
    ];
    const page = await makePage({ extraTabs });
    const writes = [];
    mockClipboard({ async writeText(text) { writes.push(text); } });
    document.hasFocus = () => true;
    document.querySelector("#select-all").click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(Boolean(dialog));
    assert.isTrue(dialog.textContent.includes("隐藏假标题"));
    const hidden = page.values.find((tab) => tab.id === 10);
    hidden.hidden = true;
    page.events.onUpdated.emit(10, { hidden: true }, { ...hidden });
    page.values.splice(page.values.findIndex((tab) => tab.id === 11), 1);
    page.events.onRemoved.emit(11, { windowId: 1 });
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.textContent.includes("全部 6"));
    assert.isTrue(dialog.textContent.includes("复制时跳过 2"));
    assert.equal(["2", "3"], [...dialog.querySelectorAll(".bt-link-copy__row")].map((node) => node.dataset.index));
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    assert.equal("", dialog.querySelector("textarea").value);
    assert.isFalse(document.documentElement.outerHTML.includes("隐藏假标题"));
    assert.isFalse(document.documentElement.outerHTML.includes("fixture-hidden"));
    assert.isFalse(document.documentElement.outerHTML.includes("关闭假标题"));
    assert.isFalse(document.documentElement.outerHTML.includes("fixture-closed"));
    assert.equal(0, writes.length);
    dialog.querySelector('[data-action="recheck"]').click();
    await waitForRefresh();
    assert.isTrue(dialog.open);
    assert.equal("仅复制可用的 4 条", dialog.querySelector('[data-action="copy"]').textContent);
    assert.equal(4, dialog.querySelectorAll(".bt-link-copy__text-row").length);
    assert.equal(0, writes.length);
    const expected = dialog.querySelector(".bt-link-copy__text").textContent;
    dialog.querySelector('[data-action="copy"]').click();
    await waitForRefresh();
    assert.equal([expected], writes);
    assert.isFalse(writes[0].includes("fixture-hidden"));
    assert.isFalse(writes[0].includes("fixture-closed"));
  });

  should("全量刷新发现隐藏及跨窗时保留预览并使原位置失效", async () => {
    const page = await makePage();
    document.querySelector("#select-all").click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    page.values[0].hidden = true;
    page.values[1].windowId = 3;
    page.events.onCreated.emit({ id: 200 });
    await waitForRefresh();
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.textContent.includes("复制时跳过 2"));
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    assert.isFalse(document.documentElement.outerHTML.includes("same.test:8443/a"));
    assert.isFalse(document.documentElement.outerHTML.includes("other.test/b"));
    dialog.querySelector('[data-action="recheck"]').click();
    await waitForRefresh();
    assert.equal("仅复制可用的 1 条", dialog.querySelector('[data-action="copy"]').textContent);
  });

  should("单行手动复制预览在刷新发现同模式跨窗时清空旧文本", async () => {
    stub(chrome.storage.local, "set", async () => {});
    const page = await makePage();
    let writes = 0;
    mockClipboard({ async writeText() { writes++; throw new Error("denied"); } });
    document.hasFocus = () => true;
    const details = openRowMenu(document.querySelector('#tabs li[data-tab-id="1"]'));
    const button = details.querySelector('[data-action="copy-url"]');
    button.focus(); button.click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(Boolean(dialog));
    assert.isFalse(details.open);
    assert.equal(dialog.querySelector('[data-action="close"]'), document.activeElement);
    assert.isTrue(dialog.querySelector("textarea").value.includes("same.test:8443/a"));
    assert.equal(1, writes);
    page.values[0].windowId = 2;
    page.events.onCreated.emit({ id: 200 });
    await waitForRefresh();
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.textContent.includes("复制时跳过 1"));
    assert.equal("", dialog.querySelector("textarea").value);
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    assert.equal(1, writes);
    dialog.querySelector('[data-action="recheck"]').click();
    await waitForRefresh();
    assert.isTrue(dialog.querySelector('[data-action="copy"]').disabled);
    assert.equal(1, writes);
  });

  should("跨窗移出与移入事件不会恢复旧来源或反复废弃已核实的余项", async () => {
    const page = await makePage();
    document.querySelector("#select-all").click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    page.values[0].windowId = 2;
    page.events.onDetached.emit(1, { oldWindowId: 1 });
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.textContent.includes("复制时跳过 1"));
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    dialog.querySelector('[data-action="recheck"]').click();
    await waitForRefresh();
    const copy = dialog.querySelector('[data-action="copy"]');
    assert.equal("仅复制可用的 2 条", copy.textContent);
    const expected = dialog.querySelector(".bt-link-copy__text").textContent;
    assert.isFalse(expected.includes("same.test:8443/a"));
    page.events.onAttached.emit(1, { newWindowId: 2 });
    await waitForRefresh();
    assert.isTrue(dialog.open);
    assert.isFalse(copy.hidden);
    assert.equal(expected, dialog.querySelector(".bt-link-copy__text").textContent);
  });

  should("活动标签变为隐藏时立即清除窗口摘要中的旧标题", async () => {
    const page = await makePage();
    Object.assign(page.values[0], { active: true, title: "隐藏前活动标题" });
    page.events.onUpdated.emit(1, { title: "隐藏前活动标题" }, { ...page.values[0] });
    await waitForRefresh();
    assert.isTrue(document.querySelector("#tabs").textContent.includes("隐藏前活动标题"));
    page.values[0].hidden = true;
    page.events.onUpdated.emit(1, { hidden: true }, { ...page.values[0] });
    assert.isFalse(document.documentElement.outerHTML.includes("隐藏前活动标题"));
    await waitForRefresh();
  });

  should("网站数量排序使用状态及搜索后的匹配数，网站选择器仍可切换", async () => {
    const extras = [
      { id: 10, windowId: 1, incognito: false, index: 2, status: "complete", title: "not A", url: "https://same.test/10" },
      { id: 13, windowId: 1, incognito: false, index: 3, status: "complete", title: "not A", url: "https://same.test/13" },
      { id: 11, windowId: 1, incognito: false, index: 4, status: "complete", title: "target B1", url: "https://other.test/11", pinned: true },
      { id: 12, windowId: 1, incognito: false, index: 5, status: "complete", title: "target B2", url: "https://other.test/12", pinned: true },
    ];
    const page = await makePage({ extraTabs: extras });
    Object.assign(page.values[0], { title: "target A", pinned: true });
    page.events.onUpdated.emit(1, { title: "target A", pinned: true }, { ...page.values[0] });
    await waitForRefresh();
    document.querySelector("#group-site").click();
    const sort = document.querySelector("#sort-order");
    sort.value = "count"; sort.dispatchEvent(new window.Event("change", { bubbles: true }));
    const headings = () => [...document.querySelectorAll(".tab-group-title")].map((node) => node.textContent);
    assert.equal(["same.test", "other.test"], headings());
    const query = document.querySelector("#query");
    query.value = "target"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(["other.test", "same.test"], headings());
    query.value = ""; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector('#status-filters [data-status="pinned"]').click();
    assert.equal(["other.test", "same.test"], headings());
    query.value = "target"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(["other.test", "same.test"], headings());
    const site = document.querySelector("#site-filter");
    assert.isTrue(Boolean(site.querySelector('[data-value="same.test"]')));
    assert.isTrue(Boolean(site.querySelector('[data-value="other.test"]')));
    const choose = async (value) => {
      document.querySelector("#site-picker summary").click(); await waitForToggle();
      site.querySelector(`[data-value="${value}"]`).click();
      await waitForToggle();
    };
    await choose("same.test");
    assert.equal(["same.test"], headings());
    await choose("other.test");
    assert.equal(["other.test"], headings());
    await choose("all");
    assert.equal(["other.test", "same.test"], headings());
  });

  should("筛选保留仍匹配的行、组与焦点，清除筛选复用原行", async () => {
    await makePage();
    const list = document.querySelector("#tabs");
    const kept = list.querySelector('li[data-tab-id="1"]');
    const filtered = list.querySelector('li[data-tab-id="2"]');
    const groups = [...list.querySelectorAll(".tab-group-header")];
    const observer = new window.MutationObserver(() => {});
    observer.observe(list, { childList: true });
    const focus = kept.querySelector('button[data-action="activate"]');
    focus.focus();
    const query = document.querySelector("#query");
    query.value = "same.test"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    const removed = observer.takeRecords().flatMap((record) => [...record.removedNodes]);
    assert.isFalse(removed.includes(kept));
    assert.isFalse(groups.some((group) => removed.includes(group)));
    assert.equal(focus, document.activeElement);
    query.value = ""; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(filtered, list.querySelector('li[data-tab-id="2"]'));
    assert.equal(focus, document.activeElement);
    observer.disconnect();
  });

  should("管理页跨窗先撤销旧身份，再以新窗口重新隔离", async () => {
    const page = await makePage();
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    page.events.onDetached.emit(99, { oldWindowId: 1 });
    assert.equal(0, document.querySelectorAll("#tabs li").length);
    assert.equal(0, document.querySelectorAll("#selected-tabs li").length);
    page.own.windowId = 2;
    page.events.onAttached.emit(99, { newWindowId: 2 });
    await waitForRefresh();
    assert.isTrue(document.querySelector("#window-scope").textContent.includes("tabManageCurrentWindow"));
    assert.isFalse(document.body.textContent.includes("private-title"));
  });

  should("管理页失去来源窗口时清除两处搜索文本和先前的分组折叠", async () => {
    const page = await makePage();
    document.querySelector('#tabs [data-action="toggle-group"]').click();
    const query = document.querySelector("#query"), site = document.querySelector("#site-filter-query");
    query.value = "same.test";
    query.dispatchEvent(new window.Event("input"));
    document.querySelector("#site-picker summary").click(); await waitForToggle();
    site.value = "other.test"; site.dispatchEvent(new window.Event("input"));
    page.events.onDetached.emit(99, { oldWindowId: 1 });
    assert.equal("", query.value);
    assert.equal("", site.value);
    assert.isFalse(document.querySelector("#site-picker").open);
    page.own.windowId = 2;
    page.events.onAttached.emit(99, { newWindowId: 2 });
    await waitForRefresh();
    assert.equal(3, document.querySelectorAll("#tabs .tab-row").length);
    assert.isFalse(document.body.textContent.includes("private-title"));
  });

  should("管理页移入其他窗口后仍隐藏时，不重新加载标签资料", async () => {
    const { api, events, own } = await makePage();
    events.onDetached.emit(own.id, { oldWindowId: 1 });
    let queries = 0;
    api.tabs.query = async () => { queries++; return []; };
    Object.assign(own, { windowId: 2, hidden: true });
    events.onAttached.emit(own.id, { newWindowId: 2 });
    await waitForRefresh();
    assert.equal(0, queries);
    assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
  });

  should("正文身份获取中的同址导航不会带入新文档", async () => {
    const page = await makePage();
    let resolveFrame;
    page.api.webNavigation.getFrame = () => new Promise((resolve) => { resolveFrame = resolve; });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#search-selected-tabs").click();
    for (let i = 0; i < 10 && !resolveFrame; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.isTrue(Boolean(resolveFrame));
    page.navigation.onCommitted.emit({ tabId: 1, frameId: 0, url: page.values[0].url, documentId: "doc-new" });
    resolveFrame({ documentId: "doc-new", url: page.values[0].url, documentLifecycle: "active" });
    await waitForRefresh();
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
    assert.isTrue(document.querySelector("#search-unavailable-dialog").open);
    assert.isTrue(document.querySelector("#search-unavailable-continue").disabled);
  });

  should("正文范围确认期间来源变为不可见时清除旧确认", async () => {
    const page = await makePage();
    page.values[0].discarded = true;
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#tabs input[data-tab-id="2"]').click();
    document.querySelector("#search-selected-tabs").click();
    await waitForRefresh();
    const dialog = document.querySelector("#search-unavailable-dialog");
    assert.isTrue(dialog.open);
    assert.isFalse(document.querySelector("#search-unavailable-continue").disabled);
    page.values[1].hidden = true;
    page.events.onUpdated.emit(2, { hidden: true }, { ...page.values[1] });
    assert.isFalse(dialog.open);
    assert.equal("", document.querySelector("#search-unavailable-list").textContent);
    await waitForRefresh();
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
  });

  should("筛选外项默认不加入，明确选择全部时保留原勾选顺序", async () => {
    const runs = [];
    await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, async run(args) { runs.push(args); return { status: "copied" }; } };
    } });
    document.querySelector('#tabs input[data-tab-id="3"]').click();
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    const scope = document.querySelector("#window-scope");
    scope.value = "1"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    document.querySelector("#copy-tab-links").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.equal("matching", document.querySelector('#scope-dialog input:checked').value);
    assert.equal("Confirm which links to copy", document.querySelector("#scope-dialog-title").textContent);
    assert.isTrue(document.querySelector("#scope-matching-items").textContent.includes("#02"));
    assert.isFalse(document.querySelector("#scope-matching-items").textContent.includes("#01"));
    assert.isTrue(document.querySelector("#scope-all-items").textContent.includes("#01"));
    assert.isFalse(document.querySelector("#scope-all-items").textContent.includes("#02"));
    assert.equal("Continue (1 pages)", document.querySelector("#scope-continue").textContent);
    document.querySelector("#scope-continue").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(["https://same.test:8443/a"], runs[0].items.map((item) => item.url));
    document.querySelector("#copy-tab-links").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.querySelector('#scope-dialog [value="all"]').click();
    assert.equal("Continue (2 pages)", document.querySelector("#scope-continue").textContent);
    document.querySelector("#scope-continue").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(["https://same.test:9443/c", "https://same.test:8443/a"], runs[1].items.map((item) => item.url));
  });

  should("范围确认在无匹配时禁止空操作，并在来源失效时清除安全来源", async () => {
    const runs = [];
    const page = await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, async run(args) { runs.push(args); return { status: "copied" }; } };
    } });
    document.querySelector('#tabs input[data-tab-id="3"]').click();
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    const query = document.querySelector("#query");
    query.value = "不存在的页面"; query.dispatchEvent(new window.Event("input", { bubbles: true }));
    document.querySelector("#copy-tab-links").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    assert.isFalse(document.querySelector("#scope-no-matching").hidden);
    const extra = document.querySelector("#scope-all-items");
    assert.isTrue(extra.textContent.indexOf("#01") < extra.textContent.indexOf("#02"));
    assert.isTrue(extra.textContent.includes("same.test"));
    document.querySelector('#scope-dialog [value="all"]').click();
    assert.isFalse(document.querySelector("#scope-continue").disabled);
    assert.equal("Continue (2 pages)", document.querySelector("#scope-continue").textContent);
    document.querySelector("#scope-continue").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(["https://same.test:9443/c", "https://same.test:8443/a"], runs[0].items.map((item) => item.url));
    document.querySelector("#copy-tab-links").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    page.navigation.onBeforeNavigate.emit({ tabId: 3, frameId: 0 });
    assert.isFalse(document.querySelector("#scope-dialog").open);
    assert.equal("", extra.textContent);
    assert.equal(1, runs.length);
    await waitForRefresh();
  });

  should("播放、静音、固定、休眠和分组改变匹配时立即撤销旧范围，保留选择", async () => {
    const runs = [];
    const page = await makePage({ messages: { commandCenterScopeChanged: { message: "标签范围已变化，请重新确认。" } }, createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    const cases = [
      ["audible", { audible: true }, { audible: false }],
      ["muted", { mutedInfo: { muted: true } }, { mutedInfo: { muted: false } }],
      ["pinned", { pinned: true }, { pinned: false }],
      ["discarded", { discarded: true }, { discarded: false }],
      ["grouped", { groupId: 5 }, { groupId: -1 }],
    ];
    const update = (change) => {
      Object.assign(page.values[0], change);
      page.events.onUpdated.emit(1, change, { ...page.values[0] });
    };
    for (const [filter, yes, no] of cases) {
      update(yes);
      document.querySelector(`#status-filters [data-status="${filter}"]`).click();
      document.querySelector("#copy-tab-links").click();
      assert.isTrue(document.querySelector("#scope-dialog").open);
      update(no);
      assert.isFalse(document.querySelector("#scope-dialog").open);
      assert.equal("标签范围已变化，请重新确认。", document.querySelector("#tab-list-status").textContent);
      document.querySelector("#scope-continue").click();
      await waitForToggle();
      assert.equal(0, runs.length);
      assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
      document.querySelector("#copy-tab-links").click();
      assert.isTrue(document.querySelector("#scope-dialog").open);
      assert.isTrue(document.querySelector("#scope-continue").disabled);
      document.querySelector("#scope-continue").click();
      document.querySelector("#scope-cancel").click();
      await waitForToggle();
      assert.equal(0, runs.length);
      update(yes);
      document.querySelector(`#status-filters [data-status="${filter}"]`).click();
    }
    await waitForRefresh();
  });

  should("相关标题和筛选变化使旧确认失效，折叠和无关更新不改变范围", async () => {
    const runs = [];
    const page = await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    Object.assign(page.values[0], { title: "专题文档", audible: true });
    page.events.onUpdated.emit(1, { title: "专题文档", audible: true }, { ...page.values[0] });
    for (const id of [1, 3]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    const query = document.querySelector("#query");
    query.value = "专题"; query.dispatchEvent(new document.defaultView.Event("input", { bubbles: true }));
    document.querySelector("#copy-tab-links").click();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    document.querySelector('#tabs button[data-group-key="window:1"]').click();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    page.values[0].title = "专题新文档";
    page.events.onUpdated.emit(1, { title: "专题新文档" }, { ...page.values[0] });
    page.events.onActivated.emit({ tabId: 2, windowId: 1 });
    await waitForRefresh();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isTrue(document.querySelector('#tabs button[data-group-key="window:1"]').getAttribute("aria-expanded") === "false");
    page.values[0].title = "其他文档";
    page.events.onUpdated.emit(1, { title: "其他文档" }, { ...page.values[0] });
    assert.isFalse(document.querySelector("#scope-dialog").open);
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    await waitForToggle();
    document.querySelector("#copy-tab-links").click();
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    query.value = "其他"; query.dispatchEvent(new document.defaultView.Event("input", { bubbles: true }));
    assert.isFalse(document.querySelector("#scope-dialog").open);
    await waitForToggle();
    assert.equal(0, runs.length);
    await waitForRefresh();
  });

  should("筛选数量不变但成员交换、筛选外成员进入时仍需重新确认", async () => {
    const runs = [];
    const page = await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    const query = document.querySelector("#query");
    query.value = "一"; query.dispatchEvent(new document.defaultView.Event("input", { bubbles: true }));
    document.querySelector("#copy-tab-links").click();
    assert.isTrue(document.querySelector("#scope-matching-items").textContent.includes("#01"));
    query.value = "二"; query.dispatchEvent(new document.defaultView.Event("input", { bubbles: true }));
    assert.isFalse(document.querySelector("#scope-dialog").open);
    await waitForToggle();
    document.querySelector("#copy-tab-links").click();
    assert.isTrue(document.querySelector("#scope-matching-items").textContent.includes("#02"));
    page.values[0].title = "二一";
    page.events.onUpdated.emit(1, { title: "二一" }, { ...page.values[0] });
    assert.isFalse(document.querySelector("#scope-dialog").open);
    await waitForToggle();
    assert.equal(0, runs.length);
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    await waitForRefresh();
  });

  should("范围变化发生在确认后异步交接前时，四个操作都不能使用旧范围", async () => {
    const runs = [];
    const page = await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    const update = (audible) => {
      page.values[0].audible = audible;
      page.events.onUpdated.emit(1, { audible }, { ...page.values[0] });
    };
    update(true);
    document.querySelector('#status-filters [data-status="audible"]').click();
    for (const action of ["copy-tab-links", "preview-tab-links", "search-selected-tabs", "convert-selected-tabs"]) {
      document.querySelector(`#${action}`).click();
      assert.isTrue(document.querySelector("#scope-dialog").open);
      document.querySelector("#scope-continue").click();
      update(false);
      await waitForToggle();
      assert.equal(0, runs.length);
      assert.isFalse(page.requests.some((request) => ["browserToolbox.tabFullTextSearchSelected", "browserToolbox.markdownBatch"].includes(request.handler)));
      update(true);
    }
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    await waitForRefresh();
  });

  should("复制正在核实来源时匹配发生变化，旧结果不能写入剪贴板", async () => {
    const writes = [];
    mockClipboard({ writeText(value) { writes.push(value); return Promise.resolve(); } });
    const page = await makePage();
    document.hasFocus = () => true;
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    page.values[0].audible = true;
    page.events.onUpdated.emit(1, { audible: true }, { ...page.values[0] });
    document.querySelector('#status-filters [data-status="audible"]').click();
    let release;
    const get = page.api.tabs.get;
    page.api.tabs.get = (id) => id === 1 ? new Promise((resolve) => { release = () => resolve({ ...page.values[0] }); }) : get(id);
    document.querySelector("#copy-tab-links").click();
    document.querySelector("#scope-continue").click();
    for (let i = 0; i < 10 && !release; i++) await waitForToggle();
    assert.isTrue(Boolean(release));
    page.values[0].audible = false;
    page.events.onUpdated.emit(1, { audible: false }, { ...page.values[0] });
    release();
    await waitForToggle();
    assert.equal([], writes);
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    await waitForRefresh();
  });

  should("正文身份核实期间匹配发生变化，不发送旧范围", async () => {
    const page = await makePage();
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    page.values[0].audible = true;
    page.events.onUpdated.emit(1, { audible: true }, { ...page.values[0] });
    document.querySelector('#status-filters [data-status="audible"]').click();
    let release;
    page.api.webNavigation.getFrame = () => new Promise((resolve) => { release = resolve; });
    document.querySelector("#search-selected-tabs").click();
    document.querySelector("#scope-continue").click();
    for (let i = 0; i < 10 && !release; i++) await waitForToggle();
    assert.isTrue(Boolean(release));
    page.values[0].audible = false;
    page.events.onUpdated.emit(1, { audible: false }, { ...page.values[0] });
    release({ documentId: "synthetic-doc", url: page.values[0].url, documentLifecycle: "active" });
    await waitForToggle();
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
    assert.isFalse(document.querySelector("#search-unavailable-dialog").open);
    await waitForRefresh();
  });

  should("转稿范围核对期间匹配发生变化，旧预览不能启动", async () => {
    const page = await makePage();
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    page.values[0].audible = true;
    page.events.onUpdated.emit(1, { audible: true }, { ...page.values[0] });
    document.querySelector('#status-filters [data-status="audible"]').click();
    let release;
    const send = page.api.runtime.sendMessage;
    page.api.runtime.sendMessage = (request) => request.handler === "browserToolbox.markdownBatch" && request.action === "preview"
      ? new Promise((resolve) => { release = () => resolve({ ok: true, items: request.items }); }) : send(request);
    document.querySelector("#convert-selected-tabs").click();
    document.querySelector("#scope-continue").click();
    for (let i = 0; i < 10 && !release; i++) await waitForToggle();
    assert.isTrue(Boolean(release));
    page.values[0].audible = false;
    page.events.onUpdated.emit(1, { audible: false }, { ...page.values[0] });
    release();
    await waitForToggle();
    assert.isTrue(document.querySelector("#markdown-batch-start").disabled);
    assert.equal("tabManageChanged", document.querySelector("#markdown-batch-status").textContent);
    assert.equal("", document.querySelector("#markdown-batch-preview").textContent);
    await waitForRefresh();
  });

  should("重复视图中未选页的移除和新建立即改变范围，重新打开使用新结果", async () => {
    const runs = [];
    const pair = { id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "副本", url: "https://same.test:8443/a" };
    const page = await makePage({ extraTabs: [pair], createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector("#view-duplicates").click();
    document.querySelector("#copy-tab-links").click();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    page.values.splice(page.values.findIndex((tab) => tab.id === 10), 1);
    page.events.onRemoved.emit(10, { windowId: 1 });
    assert.isFalse(document.querySelector("#scope-dialog").open);
    await waitForToggle();
    page.values.push(pair);
    page.events.onCreated.emit({ ...pair });
    document.querySelector("#copy-tab-links").click();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isFalse(document.querySelector("#scope-continue").disabled);
    document.querySelector("#scope-continue").click();
    await waitForToggle();
    assert.equal(["https://same.test:8443/a"], runs[0].items.map((item) => item.url));
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    await waitForRefresh();
  });

  should("缺少完整附着事件数据时等待真实范围，变化后撤销确认并清理弹窗", async () => {
    const runs = [];
    const pair = { id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "乙的副本", url: "https://other.test/b" };
    const page = await makePage({ extraTabs: [pair], createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector("#view-duplicates").click();
    document.querySelector("#copy-tab-links").click();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    let release;
    page.api.tabs.query = () => new Promise((resolve) => { release = resolve; });
    page.values.push({ id: 11, windowId: 1, incognito: false, index: 4, status: "complete", title: "甲的副本", url: "https://same.test:8443/a" });
    page.events.onAttached.emit(11, { newWindowId: 1 });
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    document.querySelector("#scope-continue").click();
    assert.equal(0, runs.length);
    release(page.values.map((tab) => ({ ...tab })));
    await waitForToggle();
    assert.isFalse(document.querySelector("#scope-dialog").open);
    assert.equal("", document.querySelector("#scope-matching-items").textContent);
    assert.equal("", document.querySelector("#scope-all-items").textContent);
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    assert.equal(0, runs.length);
  });

  should("重复视图中未选页跳转后，在核实新地址之前不能确认旧范围", async () => {
    const runs = [];
    const pair = { id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "乙的副本", url: "https://other.test/b" };
    const page = await makePage({ extraTabs: [pair], createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector("#view-duplicates").click();
    document.querySelector("#copy-tab-links").click();
    let release;
    page.api.tabs.query = () => new Promise((resolve) => { release = resolve; });
    page.values[2].url = page.values[0].url;
    page.events.onUpdated.emit(3, { url: page.values[2].url }, { ...page.values[2] });
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    document.querySelector("#scope-continue").click();
    release(page.values.map((tab) => ({ ...tab })));
    await waitForToggle();
    assert.isFalse(document.querySelector("#scope-dialog").open);
    assert.equal(0, runs.length);
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
  });

  should("无关附着事件核实后保留确认，筛选外已选项不被带入", async () => {
    const runs = [];
    const pair = { id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "乙的副本", url: "https://other.test/b" };
    const page = await makePage({ extraTabs: [pair], createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector("#view-duplicates").click();
    document.querySelector("#copy-tab-links").click();
    let release;
    page.api.tabs.query = () => new Promise((resolve) => { release = resolve; });
    page.values.push({ id: 11, windowId: 1, incognito: false, index: 4, status: "complete", title: "无关页", url: "https://unique.test/" });
    page.events.onAttached.emit(11, { newWindowId: 1 });
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    release(page.values.map((tab) => ({ ...tab })));
    await waitForToggle();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isFalse(document.querySelector("#scope-continue").disabled);
    document.querySelector("#scope-continue").click();
    await waitForToggle();
    assert.equal(["https://other.test/b"], runs[0].items.map((item) => item.url));
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
  });

  should("选中页容器身份变化后旧确认失效，清除不再可信的选中信息", async () => {
    const runs = [];
    const page = await makePage({ createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 3]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    const scope = document.querySelector("#window-scope");
    scope.value = "1"; scope.dispatchEvent(new document.defaultView.Event("change", { bubbles: true }));
    document.querySelector("#copy-tab-links").click();
    page.values[0].cookieStoreId = "synthetic-container";
    page.events.onUpdated.emit(1, { cookieStoreId: "synthetic-container" }, { ...page.values[0] });
    assert.isFalse(document.querySelector("#scope-dialog").open);
    assert.equal("", document.querySelector("#scope-matching-items").textContent);
    await waitForToggle();
    assert.equal(0, runs.length);
    assert.isFalse(document.querySelector("#selected-tabs").textContent.includes("same.test:8443"));
    assert.equal(2, document.querySelectorAll("#selected-tabs li").length);
    await waitForRefresh();
  });

  should("页面退出时关闭范围并丢弃尚未返回的快照", async () => {
    const runs = [];
    const pair = { id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "乙的副本", url: "https://other.test/b" };
    const page = await makePage({ extraTabs: [pair], createLinkCopy() {
      return { invalidate() {}, destroy() {}, run(args) { runs.push(args); return Promise.resolve({ status: "copied" }); } };
    } });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector("#view-duplicates").click();
    document.querySelector("#copy-tab-links").click();
    let release, queries = 0;
    page.api.tabs.query = () => { queries++; return new Promise((resolve) => { release = resolve; }); };
    page.events.onAttached.emit(11, { newWindowId: 1 });
    document.defaultView.dispatchEvent(new document.defaultView.Event("pagehide"));
    assert.isFalse(document.querySelector("#scope-dialog").open);
    assert.equal("", document.querySelector("#scope-all-items").textContent);
    page.events.onCreated.emit({ id: 12, windowId: 1, incognito: false, url: "https://other.test/b" });
    assert.equal(1, queries);
    release(page.values.map((tab) => ({ ...tab })));
    await waitForToggle();
    assert.equal(0, document.querySelectorAll("#selected-tabs li").length);
    assert.equal(0, runs.length);
  });

  should("较长的范围按窗口合并编号，额外选项仅显示筛选外来源且可聚焦查看", async () => {
    const extraTabs = Array.from({ length: 24 }, (_, index) => ({ id: 20 + index, windowId: 1, incognito: false,
      index: index + 3, status: "complete", title: `模拟 ${index}`, url: `https://sample.example/${index}` }));
    await makePage({ extraTabs });
    document.querySelector("#select-all").click();
    const scope = document.querySelector("#window-scope");
    scope.value = "1"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    document.querySelector("#preview-tab-links").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const matching = document.querySelector("#scope-matching-items"), extra = document.querySelector("#scope-all-items");
    assert.equal("0", matching.getAttribute("tabindex"));
    assert.equal("0", extra.getAttribute("tabindex"));
    assert.isTrue(matching.textContent.includes("#01") && matching.textContent.includes("#26"));
    assert.equal(1, matching.textContent.split("tabManageCurrentWindow").length - 1);
    assert.isTrue(extra.textContent.includes("#27"));
    assert.isFalse(extra.textContent.includes("#26"));
    assert.equal("Confirm which links to preview", document.querySelector("#scope-dialog-title").textContent);
    const close = document.querySelector("#scope-close");
    assert.equal("close", close.dataset.i18nAriaLabel);
    close.click();
    assert.isFalse(document.querySelector("#scope-dialog").open);
    assert.equal("", extra.textContent);
  });

  should("已选清单依据安全输出标记跳过原因，范围统计排除筛选外项", async () => {
    await makePage({ messages: { tabManageSelectionSummary: { message: "已选 {selected} 页 · 当前匹配 {matching} 页 · 筛选外 {outside} 页" } }, extraTabs: [
      { id: 10, windowId: 1, incognito: false, index: 5, status: "complete", title: "FAKE-SECRET-TITLE", url: "https://files.example/download?X-Amz-Algorithm=FAKE-ALGORITHM&X-Amz-Signature=FAKE-SIGNATURE" },
      { id: 11, windowId: 1, incognito: false, index: 6, status: "complete", title: "四", url: "https://four.example/" },
      { id: 12, windowId: 1, incognito: false, index: 7, status: "complete", title: "五", url: "https://five.example/" },
      { id: 13, windowId: 2, incognito: false, index: 8, status: "complete", title: "六", url: "https://six.example/" },
      { id: 14, windowId: 1, incognito: false, index: 9, status: "complete", title: "浏览器设置", url: "chrome://settings/" },
    ] });
    for (const id of [1, 10, 3, 11, 12, 13]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    const excluded = document.querySelector('#selected-tabs button[data-remove-tab-id="10"]').closest("li");
    assert.equal("true", excluded.dataset.excluded);
    assert.isFalse(excluded.querySelector(".selected-reason").hidden);
    assert.isFalse(document.documentElement.outerHTML.includes("FAKE-SIGNATURE"));
    assert.isFalse(document.documentElement.outerHTML.includes("FAKE-SECRET-TITLE"));
    assert.isTrue(Boolean(document.querySelector('#tabs li[data-tab-id="10"] .tab-badge[data-type="signature"]')));
    assert.isTrue(Boolean(document.querySelector('#tabs li[data-tab-id="14"] .tab-site-mark[data-restricted="true"] svg')));
    assert.isTrue(document.querySelector('.tab-group-header[data-grouping="window"] .tab-group-subtitle').textContent.includes("1 restricted pages"));
    assert.equal("6 selected · 5 copyable · 1 excluded", document.querySelector("#selected-copy-summary").textContent);
    const scope = document.querySelector("#window-scope");
    scope.value = "1"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal("4 selected · 3 copyable · 1 excluded", document.querySelector("#selected-copy-summary").textContent);
    assert.isFalse(document.querySelector("#selected-outside-summary").hidden);
    assert.equal("已选 6 页 · 当前匹配 4 页 · 筛选外 2 页", document.querySelector("#selected-outside-summary").textContent);
    assert.equal(6, document.querySelectorAll("#selected-tabs li").length);
  });

  should("复制上下文只含窗口和折叠状态，真实关闭、导航及未知失效按原序返回安全原因", async () => {
    const runs = [];
    const messages = { tabManageCurrentWindow: { message: "当前窗口" }, tabManageWindowNumber: { message: "窗口 {number}" },
      tabManageGroupCollapsed: { message: "组已折叠" } };
    const page = await makePage({ messages, extraTabs: [{ id: 10, windowId: 1, incognito: false, index: 5,
      status: "complete", title: "秘密标题", url: "https://fourth.example/page" }], createLinkCopy() {
      return { invalidate() {}, destroy() {}, async run(args) { runs.push(args); return { status: "preview" }; } };
    } });
    document.querySelector("#group-site").click();
    for (const id of [1, 2, 3, 10]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector('#tabs button[data-group-key="site:same.test"]').click();
    document.querySelector("#preview-tab-links").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const operation = runs[0];
    assert.equal("当前窗口 · 组已折叠", operation.items[0].contextLabel);
    assert.equal("窗口 2 · 组已折叠", operation.items[2].contextLabel);
    assert.isFalse(operation.items[0].contextLabel.includes("same.test"));
    const valid = await operation.revalidate();
    assert.equal("当前窗口 · 组已折叠", valid[0].contextLabel);
    page.navigation.onBeforeNavigate.emit({ tabId: 1, frameId: 0 });
    page.navigation.onCommitted.emit({ tabId: 1, frameId: 0 });
    page.values.splice(page.values.findIndex((tab) => tab.id === 2), 1);
    page.events.onRemoved.emit(2, { windowId: 1 });
    page.events.onDetached.emit(3, { oldWindowId: 2 });
    page.values.splice(page.values.findIndex((tab) => tab.id === 10), 1);
    const latest = await operation.revalidate();
    assert.equal(["navigated", "closed", "invalid", "invalid"], latest.map((item) => item.invalidReason));
    for (const item of latest) {
      assert.isTrue(item.invalid);
      assert.isFalse(Object.hasOwn(item, "title"));
      assert.isFalse(Object.hasOwn(item, "url"));
      assert.isFalse(Object.hasOwn(item, "contextLabel"));
    }
    await waitForRefresh();
  });

  should("转稿 21 页不截断，20 页进入原有预览且不自动启动", async () => {
    const extraTabs = Array.from({ length: 18 }, (_, index) => ({
      id: 10 + index, windowId: 1, incognito: false, index: 3 + index, status: "complete",
      title: `extra ${index}`, url: `https://extra.test/${index}`,
    }));
    const page = await makePage({ extraTabs });
    document.querySelector("#select-all").click();
    document.querySelector("#convert-selected-tabs").click();
    await waitForRefresh();
    assert.isTrue(document.querySelector("#tab-list-status").textContent.includes("tabManageOverLimit 1"));
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.markdownBatch"));
    const removals = document.querySelectorAll('#selected-tabs button[data-remove-tab-id]');
    removals[removals.length - 1].click();
    document.querySelector("#convert-selected-tabs").click();
    await waitForRefresh();
    const preview = page.requests.find((request) => request.handler === "browserToolbox.markdownBatch" && request.action === "preview");
    assert.equal(20, preview.items.length);
    assert.equal(20, document.querySelectorAll("#markdown-batch-preview li").length);
    assert.isFalse(page.requests.some((request) => request.action === "start"));
    page.values[0].hidden = true;
    page.events.onUpdated.emit(1, { hidden: true }, { ...page.values[0] });
    assert.isFalse(document.querySelector("#markdown-batch-dialog").open);
    assert.equal(0, document.querySelectorAll("#markdown-batch-preview li").length);
    assert.isTrue(document.querySelector("#markdown-batch-start").disabled);
    assert.isFalse(page.requests.some((request) => request.action === "start"));
  });

  should("组件偏好回调只更新界面，主动更改才保存且两种复制共享去跟踪状态", async () => {
    const writes = [], copies = {}, runs = [];
    stub(chrome.storage.local, "set", async (value) => { writes.push(value); });
    const page = await makePage({ createLinkCopy(options) {
      copies[options.scope] = options;
      return { invalidate() {}, destroy() {}, async run(args) { runs.push({ scope: options.scope, ...args }); return { status: "copied" }; } };
    } });
    copies.batch.onPreferences({ format: "markdown", stripTracking: true });
    assert.equal(0, writes.length);
    assert.isTrue(document.querySelector("#strip-tracking").checked);
    openRowMenu(document.querySelector('#tabs li[data-tab-id="1"]')).querySelector('[data-action="copy-url"]').click();
    await waitForRefresh();
    assert.equal("single", runs[0].scope);
    assert.isTrue(runs[0].stripTracking);
    assert.equal(["browserToolboxLinkCopySingleFormat"], Object.keys(writes[0]));
    copies.single.onPreferences({ format: "title", stripTracking: false });
    assert.isFalse(document.querySelector("#strip-tracking").checked);
    document.querySelector('#copy-formats button[data-format="url"]').click();
    await waitForRefresh();
    assert.equal(2, writes.length);
    assert.equal(["browserToolboxLinkCopyBatchFormat"], Object.keys(writes[1]));
    assert.equal("url", writes[1].browserToolboxLinkCopyBatchFormat);
    assert.equal(0, page.calls().frames);
  });

  should("网站筛选后切换窗口时，同次渲染使用重置后的网站范围", async () => {
    await makePage();
    const picker = document.querySelector("#site-picker");
    picker.querySelector("summary").click(); await waitForToggle();
    document.querySelector('#site-filter [data-value="other.test"]').click();
    assert.equal(["2"], [...document.querySelectorAll("#tabs .tab-row")].map((row) => row.dataset.tabId));
    const scope = document.querySelector("#window-scope");
    scope.value = "2"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal("tabManageWebsite", document.querySelector("#site-filter-label").textContent);
    assert.equal(["3"], [...document.querySelectorAll("#tabs .tab-row")].map((row) => row.dataset.tabId));
    assert.equal("1 / 1", document.querySelector("#tab-list-total").textContent);
  });

  for (const first of ["window", "tab"]) {
    should(`整窗关闭先收到 ${first} 事件时，一次清除整窗清单和预览，保留其他窗口`, async () => {
      const invalidations = [];
      const extraTabs = Array.from({ length: 20 }, (_, i) => ({
        id: 100 + i, windowId: 2, incognito: false, index: i + 1, status: "complete",
        title: `待关闭页面 ${i}`, url: `https://closing.test/${i}`,
      }));
      const page = await makePage({ extraTabs, createLinkCopy() {
        return {
          invalidate(indices) { invalidations.push(indices); }, destroy() {},
          async run() { return { status: "preview" }; },
        };
      } });
      document.querySelector("#select-all").click();
      document.querySelector("#preview-tab-links").click();
      await waitForToggle();
      const ids = page.values.filter((tab) => tab.windowId === 2 && !tab.incognito).map((tab) => tab.id);
      page.values.splice(0, page.values.length, ...page.values.filter((tab) => tab.windowId !== 2));
      page.wins.splice(1, 1);
      let queries = 0;
      const query = page.api.tabs.query;
      page.api.tabs.query = () => { queries++; return query(); };
      const removed = (id) => page.events.onRemoved.emit(id, { windowId: 2, isWindowClosing: true });
      if (first === "tab") removed(ids[0]);
      else page.api.windows.onRemoved.emit(2);
      assert.equal(2, document.querySelectorAll("#tabs .tab-row").length);
      assert.equal(2, document.querySelectorAll("#selected-tabs > li").length);
      assert.isFalse(document.documentElement.outerHTML.includes("closing.test"));
      for (const id of ids.slice(first === "tab" ? 1 : 0)) removed(id);
      if (first === "tab") page.api.windows.onRemoved.emit(2);
      await waitForRefresh();
      assert.equal([ids.map((_, index) => index + 2)], invalidations);
      assert.equal(1, queries);
      assert.equal({ gets: 0, frames: 0 }, page.calls());
    });
  }

  should("整窗关闭后浏览器仍短暂返回旧窗口，不能恢复其资料和清单", async () => {
    const page = await makePage();
    document.querySelector("#select-all").click();
    page.events.onRemoved.emit(3, { windowId: 2, isWindowClosing: true });
    await waitForRefresh();
    assert.equal(null, document.querySelector('#tabs input[data-tab-id="3"]'));
    assert.isFalse(document.documentElement.outerHTML.includes("same.test:9443/c"));
    assert.equal(2, document.querySelectorAll("#selected-tabs > li").length);
    page.values.splice(2, 1);
    page.wins.splice(1, 1);
    page.api.windows.onRemoved.emit(2);
    page.events.onMoved.emit(1);
    await waitForRefresh();
    assert.equal(2, document.querySelectorAll("#tabs .tab-row").length);
  });

  should("选中的窗口关闭后，同次渲染回到全部窗口并保留仍有效的网站筛选", async () => {
    const page = await makePage(), scope = document.querySelector("#window-scope");
    scope.value = "2"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    document.querySelector("#site-picker summary").click(); await waitForToggle();
    document.querySelector('#site-filter [data-value="same.test"]').click();
    assert.equal(["3"], [...document.querySelectorAll("#tabs .tab-row")].map((row) => row.dataset.tabId));
    page.values.splice(page.values.findIndex((tab) => tab.id === 3), 1);
    page.events.onRemoved.emit(3, { windowId: 2 });
    assert.equal("all", scope.value);
    assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
    assert.equal(["1"], [...document.querySelectorAll("#tabs .tab-row")].map((row) => row.dataset.tabId));
    assert.equal("1 / 2", document.querySelector("#tab-list-total").textContent);
    await waitForRefresh();
  });

  should("Esc 逐个关闭行菜单并恢复焦点，输入法组合期间不关闭", async () => {
    await makePage();
    const first = openRowMenu(document.querySelector('#tabs li[data-tab-id="1"]'));
    const second = openRowMenu(document.querySelector('#tabs li[data-tab-id="2"]'));
    const button = second.querySelector('[data-action="copy-url"]'); button.focus();
    button.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
    assert.isTrue(second.open);
    const composing229 = new window.KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true });
    button.dispatchEvent(composing229);
    assert.isTrue(second.open);
    const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    button.dispatchEvent(escape);
    assert.isTrue(escape.defaultPrevented);
    assert.isFalse(second.open);
    assert.isTrue(first.open);
    assert.equal(second.querySelector("summary"), document.activeElement);
    assert.equal(0, second.querySelectorAll(".tab-row-menu button").length);
    const firstButton = first.querySelector('[data-action="copy-title"]'); firstButton.focus();
    firstButton.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.isFalse(first.open);
    assert.equal(first.querySelector("summary"), document.activeElement);
    openRowMenu(document.querySelector('#tabs li[data-tab-id="1"]'));
  });

  should("中键核实期间才出现保护状态时先确认，取消不关闭任何标签", async () => {
    const page = await makePage(), removed = [];
    page.api.tabs.remove = async (id) => { removed.push(id); };
    let confirmations = 0;
    window.confirm = () => { confirmations++; return false; };
    const button = document.querySelector('#tabs button[data-tab-id="1"][data-action="activate"]');
    for (const [field, value] of [["pinned", true], ["audible", true], ["active", true], ["groupId", 4], ["splitViewId", 8]]) {
      let release;
      page.api.tabs.get = () => new Promise((resolve) => { release = () => resolve({ ...page.values[0] }); });
      button.dispatchEvent(new window.MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
      assert.isTrue(Boolean(release));
      page.values[0][field] = value; release();
      await waitForToggle();
      assert.equal([], removed);
      delete page.values[0][field];
    }
    assert.equal(5, confirmations);
  });

  should("中键保护确认后重新核对身份，原有保护取消及确认关闭均有效", async () => {
    const page = await makePage(), removed = [];
    page.api.tabs.remove = async (id) => { removed.push(id); };
    const button = document.querySelector('#tabs button[data-tab-id="1"][data-action="activate"]');
    const originalUrl = page.values[0].url;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    let checks = 0;
    window.confirm = () => false;
    page.api.tabs.get = async () => { checks++; return { ...page.values[0] }; };
    button.dispatchEvent(new window.MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    await waitForToggle();
    assert.equal(0, checks);
    assert.equal([], removed);
    window.confirm = () => true;
    button.dispatchEvent(new window.MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    await waitForToggle();
    assert.equal([1], removed);

    removed.length = 0; page.values[0].pinned = false;
    page.events.onUpdated.emit(1, { pinned: false }, { ...page.values[0] });
    let release, first = true;
    page.api.tabs.get = () => {
      if (first) { first = false; return new Promise((resolve) => { release = () => resolve({ ...page.values[0] }); }); }
      return Promise.resolve({ ...page.values[0] });
    };
    window.confirm = () => { page.values[0].url = "https://changed.example/"; return true; };
    button.dispatchEvent(new window.MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    page.values[0].audible = true; release();
    await waitForToggle();
    assert.equal([], removed);
    page.values[0].url = originalUrl;
    await waitForRefresh();
  });

  should("没有范围框的复制预览在匹配移出后永久失效，关闭后可以重新发起", async () => {
    const page = await makePage();
    document.hasFocus = () => true;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(Boolean(dialog));
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
    page.values[0].pinned = false;
    page.events.onUpdated.emit(1, { pinned: false }, { ...page.values[0] });
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    assert.equal("", dialog.querySelector("textarea").value);
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    dialog.querySelector('[data-action="recheck"]').click();
    await waitForRefresh();
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    assert.isTrue(dialog.querySelector('[data-action="copy"]').hidden);
    dialog.querySelector('[data-action="close"]').click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
  });

  should("复制核实尚未返回就失效，关闭旧弹窗后仍可立即重新发起", async () => {
    const page = await makePage();
    document.hasFocus = () => true;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    const get = page.api.tabs.get;
    let release;
    page.api.tabs.get = () => new Promise((resolve) => { release = () => resolve({ ...page.values[0] }); });
    document.querySelector("#preview-tab-links").click();
    for (let i = 0; i < 10 && !release; i++) await waitForToggle();
    assert.isTrue(Boolean(release));
    page.values[0].pinned = false;
    page.events.onUpdated.emit(1, { pinned: false }, { ...page.values[0] });
    await waitForToggle();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(Boolean(dialog));
    dialog.querySelector('[data-action="close"]').click();
    page.api.tabs.get = get;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    assert.isTrue(dialog.open);
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
    release(); await waitForToggle();
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
  });

  should("已确认匹配范围的手动复制内容随状态变化清空，重核不能复活", async () => {
    const page = await makePage();
    mockClipboard({ async writeText() { throw new Error("denied"); } });
    document.hasFocus = () => true;
    page.values[0].audible = true;
    page.events.onUpdated.emit(1, { audible: true }, { ...page.values[0] });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector('#status-filters [data-status="audible"]').click();
    document.querySelector("#copy-tab-links").click();
    document.querySelector("#scope-continue").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]"), textarea = dialog.querySelector("textarea");
    dialog.querySelector('[data-action="select-all"]').click();
    await waitForRefresh();
    assert.isTrue(textarea.value.includes("same.test:8443/a"));
    assert.equal(textarea, document.activeElement);
    page.values[0].audible = false;
    page.events.onUpdated.emit(1, { audible: false }, { ...page.values[0] });
    assert.equal("", textarea.value);
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    const event = new window.Event("copy", { bubbles: true, cancelable: true });
    textarea.dispatchEvent(event);
    assert.isTrue(event.defaultPrevented);
    page.values[0].audible = true;
    page.events.onUpdated.emit(1, { audible: true }, { ...page.values[0] });
    dialog.querySelector('[data-action="recheck"]').click();
    await waitForRefresh();
    assert.equal("", textarea.value);
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
  });

  should("已确认匹配范围后，筛选外的已选页进入范围也需重新发起", async () => {
    const page = await makePage();
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    document.querySelector("#preview-tab-links").click();
    document.querySelector("#scope-continue").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
    page.values[1].pinned = true;
    page.events.onUpdated.emit(2, { pinned: true }, { ...page.values[1] });
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    assert.isTrue(dialog.querySelector('[data-action="copy"]').hidden);
    await waitForRefresh();
  });

  should("主动选择全部后筛选匹配变化，不撤销已明确选择的全部范围", async () => {
    const writes = [], page = await makePage();
    mockClipboard({ async writeText(value) { writes.push(value); } });
    document.hasFocus = () => true;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    document.querySelector("#preview-tab-links").click();
    document.querySelector('#scope-dialog [value="all"]').click();
    document.querySelector("#scope-continue").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("other.test/b"));
    page.values[0].pinned = false;
    page.events.onUpdated.emit(1, { pinned: false }, { ...page.values[0] });
    await waitForRefresh();
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
    dialog.querySelector('[data-action="copy"]').click();
    await waitForRefresh();
    assert.equal(1, writes.length);
    assert.isTrue(writes[0].includes("same.test:8443/a"));
    assert.isTrue(writes[0].includes("other.test/b"));
  });

  should("重复视图中的未选页改变但通知未到，最终复制前重算匹配", async () => {
    const writes = [];
    const pair = { id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "重复页", url: "https://same.test:8443/a" };
    const page = await makePage({ extraTabs: [pair] });
    mockClipboard({ async writeText(value) { writes.push(value); } });
    document.hasFocus = () => true;
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#view-duplicates").click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
    page.values.find((tab) => tab.id === 10).url = "https://different.example/";
    dialog.querySelector('[data-action="copy"]').click();
    await waitForRefresh();
    assert.equal([], writes);
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
  });

  for (const action of ["copy-tab-links", "search-selected-tabs"]) {
    should(`${action} 从 tabs.get 识别通知尚未到达的筛选变化`, async () => {
      const writes = [], page = await makePage();
      mockClipboard({ async writeText(value) { writes.push(value); } });
      document.hasFocus = () => true;
      page.values[0].pinned = true;
      page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
      document.querySelector('#tabs input[data-tab-id="1"]').click();
      document.querySelector('#status-filters [data-status="pinned"]').click();
      let release;
      page.api.tabs.get = () => new Promise((resolve) => { release = () => resolve({ ...page.values[0] }); });
      document.querySelector(`#${action}`).click();
      for (let i = 0; i < 10 && !release; i++) await waitForToggle();
      assert.isTrue(Boolean(release));
      page.values[0].pinned = false; release();
      await waitForRefresh();
      assert.equal([], writes);
      assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
      assert.equal("commandCenterScopeChanged", document.querySelector("#tab-list-status").textContent);
    });
  }

  should("复制预览就绪后通知延迟，最终复制从最新标签状态撤销旧范围", async () => {
    const writes = [], page = await makePage();
    mockClipboard({ async writeText(value) { writes.push(value); } });
    document.hasFocus = () => true;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    document.querySelector("#preview-tab-links").click();
    await waitForRefresh();
    const dialog = document.querySelector("dialog.bt-link-copy[open]");
    assert.isTrue(dialog.querySelector(".bt-link-copy__text").textContent.includes("same.test:8443/a"));
    page.values[0].pinned = false;
    dialog.querySelector('[data-action="copy"]').click();
    await waitForRefresh();
    assert.equal([], writes);
    assert.equal("", dialog.querySelector(".bt-link-copy__text").textContent);
    assert.isTrue(dialog.querySelector('[data-action="copy"]').hidden);
  });

  for (const action of ["copy-tab-links", "search-selected-tabs", "convert-selected-tabs"]) {
    should(`${action} 通知未到时也核对已选但原本不匹配的页，不能沿用旧确认`, async () => {
      const page = await makePage(), writes = [];
      mockClipboard({ async writeText(text) { writes.push(text); } });
      document.hasFocus = () => true;
      page.values[0].pinned = true;
      page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
      for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
      document.querySelector('#status-filters [data-status="pinned"]').click();
      document.querySelector(`#${action}`).click();
      const scope = document.querySelector("#scope-dialog");
      assert.isTrue(scope.open);
      assert.equal("1", scope.dataset.matchingCount);
      page.values[1].pinned = true;
      document.querySelector("#scope-continue").click();
      await waitForRefresh();
      assert.equal([], writes);
      assert.isFalse(page.requests.some((entry) => entry.items));
      assert.equal("commandCenterScopeChanged", document.querySelector("#tab-list-status").textContent);
      assert.equal(0, document.querySelectorAll("#markdown-batch-preview li").length);
      assert.equal(2, document.querySelectorAll("#tabs .tab-row").length);
    });
  }

  should("正文搜索两次复核间同址更换文档且通知未送达时不交接", async () => {
    const page = await makePage();
    let reads = 0;
    page.api.webNavigation.getFrame = async () => ({
      documentId: `synthetic-${++reads}`, url: page.values[0].url, documentLifecycle: "active",
    });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#search-selected-tabs").click();
    await waitForRefresh();
    assert.equal(2, reads);
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
    assert.equal("tabManageChanged", document.querySelector("#tab-list-status").textContent);
    assert.equal("true", document.querySelector("#selected-tabs > li").dataset.excluded);
    page.api.webNavigation.getFrame = async () => ({
      documentId: "synthetic-2", url: page.values[0].url, documentLifecycle: "active",
    });
    document.querySelector("#search-selected-tabs").click();
    await waitForRefresh();
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
  });

  for (const reloaded of [true, false]) {
    should(`仅搜可用项时确认期间同址${reloaded ? "更换文档须中止" : "文档未变可继续"}`, async () => {
      const page = await makePage();
      page.values[1].discarded = true;
      for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
      document.querySelector("#search-selected-tabs").click();
      await waitForCondition(() => document.querySelector("#search-unavailable-dialog").open);
      if (reloaded) page.api.webNavigation.getFrame = async () => ({
        documentId: "replacement", url: page.values[0].url, documentLifecycle: "active",
      });
      document.querySelector("#search-unavailable-continue").click();
      await waitForRefresh();
      const sent = page.requests.filter((request) => request.handler === "browserToolbox.tabFullTextSearchSelected");
      assert.equal(reloaded ? [] : [["doc-1"]], sent.map(({ items }) => items.map((item) => item.documentId)));
      assert.equal("", document.querySelector("#search-unavailable-list").textContent);
    });
  }

  should("正文最后读取文档身份期间标签变为隐藏，不交接且立即移除旧资料", async () => {
    const page = await makePage();
    let reads = 0;
    page.api.webNavigation.getFrame = async () => {
      if (++reads === 2) page.values[0].hidden = true;
      return { documentId: "doc-1", url: page.values[0].url, documentLifecycle: "active" };
    };
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#search-selected-tabs").click();
    await waitForRefresh();
    assert.equal(2, reads);
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
    assert.isFalse(document.documentElement.outerHTML.includes("same.test:8443/a"));
  });

  should("复制预览主动复核发现已隐藏来源，也从清单和列表清除", async () => {
    const page = await makePage(), writes = [];
    mockClipboard({ async writeText(text) { writes.push(text); } });
    document.hasFocus = () => true;
    document.querySelector('#tabs input[data-tab-id="2"]').click();
    document.querySelector("#preview-tab-links").click();
    await waitForCondition(() => Boolean(document.querySelector("dialog.bt-link-copy[open]")));
    page.values[1].hidden = true;
    document.querySelector('dialog.bt-link-copy[open] [data-action="copy"]').click();
    await waitForRefresh();
    assert.equal([], writes);
    assert.isFalse(document.documentElement.outerHTML.includes("other.test"));
    assert.equal(0, document.querySelectorAll("#selected-tabs > li").length);
  });

  should("标签在核对时已隐藏但尚未收到通知，正文确认不再展示旧标题", async () => {
    const page = await makePage();
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    page.values[1].hidden = true;
    document.querySelector("#search-selected-tabs").click();
    await waitForRefresh();
    assert.isFalse(document.querySelector("#search-unavailable-list").textContent.includes("二"));
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
    assert.equal(null, document.querySelector('#tabs .tab-row[data-tab-id="2"]'));
    assert.isFalse(document.querySelector("#selected-tabs").textContent.includes("other.test"));
  });

  should("正文首次核实后通知延迟，发送前复核发现匹配变化时停止", async () => {
    const page = await makePage();
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    let frames = 0;
    page.api.webNavigation.getFrame = async () => {
      if (++frames === 1) page.values[0].pinned = false;
      return { documentId: "synthetic-doc", url: page.values[0].url, documentLifecycle: "active" };
    };
    document.querySelector("#search-selected-tabs").click();
    await waitForRefresh();
    assert.isTrue(frames >= 1);
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.tabFullTextSearchSelected"));
    assert.equal("commandCenterScopeChanged", document.querySelector("#tab-list-status").textContent);
  });

  should("Markdown 预览前读取最新标签状态，通知未到也不发送旧范围", async () => {
    const page = await makePage();
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    let release;
    page.api.tabs.get = () => new Promise((resolve) => { release = () => resolve({ ...page.values[0] }); });
    document.querySelector("#convert-selected-tabs").click();
    for (let i = 0; i < 10 && !release; i++) await waitForToggle();
    assert.isTrue(Boolean(release));
    page.values[0].pinned = false; release();
    await waitForRefresh();
    assert.isFalse(page.requests.some((request) => request.handler === "browserToolbox.markdownBatch"));
    assert.equal("", document.querySelector("#markdown-batch-preview").textContent);
    assert.isTrue(document.querySelector("#markdown-batch-start").disabled);
  });

  should("Markdown 旧预览请求未返回时失效，关闭后可重试且迟到结果不覆盖新预览", async () => {
    const page = await makePage(), send = page.api.runtime.sendMessage;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    let release, first = true;
    page.api.runtime.sendMessage = (request) => {
      if (request.handler === "browserToolbox.markdownBatch" && request.action === "preview" && first) {
        first = false; return new Promise((resolve) => { release = () => resolve({ ok: true, items: request.items }); });
      }
      return send(request);
    };
    document.querySelector("#convert-selected-tabs").click();
    for (let i = 0; i < 10 && !release; i++) await waitForToggle();
    assert.isTrue(Boolean(release));
    page.values[0].pinned = false;
    page.events.onUpdated.emit(1, { pinned: false }, { ...page.values[0] });
    await waitForToggle();
    document.querySelector("#markdown-batch-cancel").click();
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector("#convert-selected-tabs").click();
    await waitForRefresh();
    const preview = document.querySelector("#markdown-batch-preview");
    assert.equal(1, preview.querySelectorAll("li").length);
    assert.isFalse(document.querySelector("#markdown-batch-start").disabled);
    const text = preview.textContent;
    release(); await waitForToggle();
    assert.equal(text, preview.textContent);
    assert.isFalse(document.querySelector("#markdown-batch-start").disabled);
  });

  should("Markdown 预览就绪后通知延迟时，启动前读取最新状态并允许关闭重试", async () => {
    const page = await makePage({ messages: { tabManageChanged: { message: "来源已变化，请重新选择" } } });
    const send = page.api.runtime.sendMessage;
    page.api.runtime.sendMessage = async (request) => {
      if (request.handler === "browserToolbox.markdownBatch" && request.action === "start") {
        page.requests.push(request); return { ok: true };
      }
      return send(request);
    };
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    document.querySelector("#convert-selected-tabs").click();
    await waitForRefresh();
    const preview = document.querySelector("#markdown-batch-preview"), start = document.querySelector("#markdown-batch-start");
    assert.equal(1, preview.querySelectorAll("li").length);
    assert.isFalse(start.disabled);
    page.values[0].pinned = false; start.click();
    await waitForRefresh();
    assert.isFalse(page.requests.some((request) => request.action === "start"));
    assert.equal("", preview.textContent);
    assert.isTrue(start.disabled);
    const priorPreviews = page.requests.filter((request) => request.action === "preview").length;
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    const readingScope = document.querySelector("#markdown-batch-scope");
    readingScope.value = "article"; readingScope.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal("来源已变化，请重新选择", document.querySelector("#markdown-batch-status").textContent);
    await waitForRefresh();
    assert.equal(priorPreviews, page.requests.filter((request) => request.action === "preview").length);
    assert.equal("", preview.textContent);
    assert.equal("来源已变化，请重新选择", document.querySelector("#markdown-batch-status").textContent);
    document.querySelector("#markdown-batch-cancel").click();
    document.querySelector("#convert-selected-tabs").click();
    await waitForRefresh();
    assert.isFalse(start.disabled);
    start.click(); await waitForRefresh();
    assert.equal(1, page.requests.filter((request) => request.action === "start").length);
    assert.isFalse(document.querySelector("#markdown-batch-dialog").open);
  });

  should("Markdown 主动选择全部后，即使匹配状态变化仍可启动所选范围", async () => {
    const page = await makePage();
    const send = page.api.runtime.sendMessage;
    page.api.runtime.sendMessage = async (request) => {
      if (request.handler === "browserToolbox.markdownBatch" && request.action === "start") {
        page.requests.push(request); return { ok: true };
      }
      return send(request);
    };
    page.values[0].pinned = true;
    page.events.onUpdated.emit(1, { pinned: true }, { ...page.values[0] });
    for (const id of [1, 2]) document.querySelector(`#tabs input[data-tab-id="${id}"]`).click();
    document.querySelector('#status-filters [data-status="pinned"]').click();
    document.querySelector("#convert-selected-tabs").click();
    document.querySelector('#scope-dialog [value="all"]').click();
    document.querySelector("#scope-continue").click();
    await waitForRefresh();
    assert.equal(2, document.querySelectorAll("#markdown-batch-preview li").length);
    page.values[0].pinned = false;
    document.querySelector("#markdown-batch-start").click();
    await waitForRefresh();
    assert.equal(1, page.requests.filter((request) => request.action === "start").length);
  });

  should("异步复制复核期间重复点击不会丢失首个来源的失效通知", async () => {
    let release, runs = 0, invalidations = 0;
    const page = await makePage({ createLinkCopy() {
      return {
        invalidate() { invalidations++; }, destroy() {},
        run() { runs++; return new Promise((resolve) => { release = resolve; }); },
      };
    } });
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#copy-tab-links").click();
    document.querySelector("#copy-tab-links").click();
    for (let i = 0; i < 10 && !release; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(1, runs);
    page.navigation.onCommitted.emit({ tabId: 1, frameId: 0, url: page.values[0].url });
    assert.equal(1, invalidations);
    release({ status: "stale" });
    await waitForRefresh();
  });

  should("单独的标题通知带有待导航网址时也立即撤旧资料，不等延迟查询", async () => {
    const page = await makePage();
    document.querySelector('#tabs input[data-tab-id="2"]').click();
    const query = document.querySelector("#query");
    query.value = "other.test"; query.dispatchEvent(new window.Event("input"));
    const item = page.values[1];
    item.pendingUrl = "https://destination.test/new";
    item.title = "仍属于旧文档";
    page.events.onUpdated.emit(2, { title: item.title }, { ...item });
    assert.isFalse(document.documentElement.outerHTML.includes("other.test/b"));
    assert.isFalse(document.documentElement.outerHTML.includes("仍属于旧文档"));
    assert.isFalse(document.documentElement.outerHTML.includes("destination.test/new"));
    await waitForRefresh();
    assert.equal("true", document.querySelector("#selected-tabs > li").dataset.excluded);
  });

  should("全量查询先发现导航时，旧标题和网址也立即隐去，完成后不恢复旧授权", async () => {
    const page = await makePage();
    const item = page.values[1];
    document.querySelector('#tabs input[data-tab-id="2"]').click();
    item.pendingUrl = "https://destination.test/new";
    item.status = "loading";
    page.events.onMoved.emit(1);
    await waitForRefresh();
    const row = document.querySelector('#tabs .tab-row[data-tab-id="2"]');
    assert.isFalse(row.textContent.includes("二"));
    assert.isFalse(document.documentElement.outerHTML.includes("other.test/b"));
    assert.isFalse(document.documentElement.outerHTML.includes("destination.test/new"));
    item.url = item.pendingUrl; delete item.pendingUrl;
    item.status = "complete"; item.title = "新标题";
    page.events.onUpdated.emit(2, { status: "complete" }, { ...item });
    await waitForRefresh();
    assert.isTrue(document.querySelector('#tabs .tab-row[data-tab-id="2"]').textContent.includes("新标题"));
    assert.isFalse(document.querySelector("#selected-tabs").textContent.includes("新标题"));
    assert.isFalse(document.querySelector("#selected-tabs").textContent.includes("destination.test"));
  });

  should("单窗口唯一页面同址刷新保留窗口、网站与复制确认", async () => {
    stub(chrome.storage.local, "get", async () => ({}));
    stub(chrome.storage.local, "set", async () => {});
    const writes = [], page = await makePage({ messages: {
      tabManageSelectionSummary: { message: "已选 {selected} 页 · 当前匹配 {matching} 页 · 筛选外 {outside} 页" },
    } });
    mockClipboard({ async writeText(value) { writes.push(value); } });
    document.hasFocus = () => true;
    document.querySelector('#copy-formats [data-format="title"]').click();
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    const scope = document.querySelector("#window-scope");
    scope.value = "2"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    document.querySelector("#site-picker summary").click(); await waitForToggle();
    document.querySelector('#site-filter [data-value="same.test"]').click();
    assert.equal("三", document.querySelector('#tabs [data-action="activate"]').textContent);
    page.navigation.onBeforeNavigate.emit({ tabId: 3, frameId: 0, url: page.values[2].url });
    assert.equal("2", scope.value);
    assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
    assert.isFalse(document.querySelector("#tabs").textContent.includes("三"));
    page.values[2].status = "loading";
    page.events.onUpdated.emit(3, { status: "loading" }, { ...page.values[2] });
    await waitForRefresh();
    assert.equal("2", scope.value);
    assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
    assert.isFalse(document.querySelector("#tabs").textContent.includes("三"));
    page.navigation.onCommitted.emit({ tabId: 3, frameId: 0, url: page.values[2].url });
    Object.assign(page.values[2], { status: "complete", title: "刷新后的页面" });
    page.events.onUpdated.emit(3, { status: "complete" }, { ...page.values[2] });
    await waitForRefresh();
    assert.equal("2", scope.value);
    assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
    assert.equal("刷新后的页面", document.querySelector('#tabs [data-action="activate"]').textContent);
    assert.equal("已选 1 页 · 当前匹配 0 页 · 筛选外 1 页", document.querySelector("#selection-summary").textContent);
    document.querySelector("#copy-tab-links").click(); await waitForToggle();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    assert.equal([], writes);
    document.querySelector('#scope-dialog [value="all"]').click();
    assert.equal("Continue (1 pages)", document.querySelector("#scope-continue").textContent);
    document.querySelector("#scope-continue").click(); await waitForRefresh();
    assert.equal(["一\nhttps://same.test:8443/a"], writes);
  });

  should("跨站或关闭最后页面不会悄悄扩大发送范围", async () => {
    const writes = [], page = await makePage();
    mockClipboard({ async writeText(value) { writes.push(value); } });
    document.hasFocus = () => true;
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#site-picker summary").click(); await waitForToggle();
    document.querySelector('#site-filter [data-value="other.test"]').click();
    page.navigation.onBeforeNavigate.emit({ tabId: 2, frameId: 0, url: "https://new.test/" });
    page.values[1].status = "loading";
    page.events.onUpdated.emit(2, { status: "loading" }, { ...page.values[1] });
    page.navigation.onCommitted.emit({ tabId: 2, frameId: 0, url: "https://new.test/" });
    Object.assign(page.values[1], { url: "https://new.test/", title: "跨站新页", status: "complete" });
    page.events.onUpdated.emit(2, { url: page.values[1].url, status: "complete" }, { ...page.values[1] });
    await waitForRefresh();
    assert.equal("other.test", document.querySelector("#site-filter-label").textContent);
    assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
    document.querySelector("#copy-tab-links").click(); await waitForToggle();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    assert.equal([], writes);
    document.querySelector("#scope-cancel").click();
    page.values.splice(page.values.findIndex((tab) => tab.id === 2), 1);
    page.events.onRemoved.emit(2, { windowId: 1 });
    await waitForRefresh();
    assert.equal("other.test", document.querySelector("#site-filter-label").textContent);
    assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
    document.querySelector("#copy-tab-links").click(); await waitForToggle();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.equal([], writes);
    document.querySelector("#scope-cancel").click();
    const scope = document.querySelector("#window-scope");
    scope.value = "2"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.equal("tabManageWebsite", document.querySelector("#site-filter-label").textContent);
    assert.equal(["3"], [...document.querySelectorAll("#tabs .tab-row")].map((row) => row.dataset.tabId));
  });

  should("持续标题事件且查询更慢时仍刷新并采用较新标题", async () => {
    const page = await makePage(), original = page.api.tabs.query, pending = [];
    let tick = 0;
    page.api.tabs.query = () => {
      const captured = page.values.map((tab) => ({ ...tab }));
      return new Promise((resolve) => pending.push({ captured, resolve }));
    };
    const update = () => {
      page.values[0].title = `持续标题 ${++tick}`;
      page.values[0].lastAccessed = tick;
      page.events.onUpdated.emit(1, { title: page.values[0].title }, { ...page.values[0] });
    };
    const updates = setInterval(update, 15);
    try {
      const fresh = { id: 10, windowId: 1, incognito: false, index: 3, status: "complete", title: "新出现的页面", url: "https://fresh.test/" };
      page.values.push(fresh); page.events.onCreated.emit({ ...fresh });
      await waitForCondition(() => pending.length > 0);
      const first = pending.shift();
      update(); update();
      const newest = tick;
      first.resolve(first.captured);
      await waitForCondition(() => Boolean(document.querySelector('#tabs [data-tab-id="10"]')));
      const shown = Number(document.querySelector('#tabs [data-action="activate"][data-tab-id="1"]').textContent.replace("持续标题 ", ""));
      assert.isTrue(shown >= newest);
    } finally {
      clearInterval(updates);
      page.api.tabs.query = original;
      for (const query of pending) query.resolve(query.captured);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });

  should("窗口末页关闭后旧查询不能恢复内容或窗口范围", async () => {
    const page = await makePage(), scope = document.querySelector("#window-scope");
    scope.value = "2"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
    document.querySelector("#site-picker summary").click(); await waitForToggle();
    document.querySelector('#site-filter [data-value="same.test"]').click();
    const old = page.values.map((tab) => ({ ...tab }));
    let release;
    page.api.tabs.query = () => new Promise((resolve) => { release = () => resolve(old); });
    page.events.onMoved.emit(1, { windowId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.isTrue(Boolean(release));
    page.navigation.onBeforeNavigate.emit({ tabId: 3, frameId: 0, url: page.values[2].url });
    page.values.splice(page.values.findIndex((tab) => tab.id === 3), 1);
    page.events.onRemoved.emit(3, { windowId: 2 });
    assert.equal("all", scope.value);
    assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
    release(); await waitForToggle();
    assert.isFalse(document.querySelector("#tabs").textContent.includes("三"));
    page.api.tabs.query = async () => page.values.map((tab) => ({ ...tab }));
    await waitForRefresh();
    assert.equal("all", scope.value);
    assert.isFalse(document.querySelector("#tabs").textContent.includes("三"));
  });

  should("方向键跳过多个禁用复选框但标题仍可逐项访问", async () => {
    await makePage({ extraTabs: [
      { id: 10, windowId: 1, incognito: false, index: 0.3, status: "complete", title: "受限一", url: "about:blank" },
      { id: 11, windowId: 1, incognito: false, index: 0.6, status: "complete", title: "受限二", url: "chrome://settings/" },
    ] });
    const input = (id) => document.querySelector(`#tabs input[data-tab-id="${id}"]`);
    const button = (id) => document.querySelector(`#tabs button[data-action="activate"][data-tab-id="${id}"]`);
    const key = (control, value) => control.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
    assert.isTrue(input(10).disabled); assert.isTrue(input(11).disabled);
    input(1).focus(); key(input(1), "ArrowDown"); assert.isTrue(input(2) === document.activeElement);
    key(input(2), "ArrowUp"); assert.isTrue(input(1) === document.activeElement);
    button(1).focus(); key(button(1), "ArrowDown"); assert.isTrue(button(10) === document.activeElement);
    key(button(10), "ArrowDown"); assert.isTrue(button(11) === document.activeElement);
    key(button(11), "ArrowUp"); assert.isTrue(button(10) === document.activeElement);
  });

  for (const mode of ["事件", "刷新快照"]) {
    should(`${mode}发现网站标签变为不可见时移除网站信息且不扩大复制范围`, async () => {
      const writes = [], page = await makePage();
      mockClipboard({ async writeText(value) { writes.push(value); } });
      document.hasFocus = () => true;
      document.querySelector('#tabs input[data-tab-id="1"]').click();
      document.querySelector("#site-picker summary").click(); await waitForToggle();
      document.querySelector('#site-filter [data-value="other.test"]').click();
      page.values[1].hidden = true;
      if (mode === "事件") page.events.onUpdated.emit(2, { hidden: true }, { ...page.values[1] });
      else page.events.onCreated.emit({ id: 200 });
      await waitForRefresh();
      assert.isFalse(document.documentElement.outerHTML.includes("other.test"));
      assert.isFalse(document.querySelector("#tabs").textContent.includes("二"));
      document.querySelector("#copy-tab-links").click(); await waitForToggle();
      assert.isTrue(document.querySelector("#scope-dialog").open);
      assert.isTrue(document.querySelector("#scope-continue").disabled);
      assert.equal([], writes);
      document.querySelector("#scope-cancel").click();
    });
  }

  should("导航中标签变为隐藏时不在网站选择器保留其网站", async () => {
    const page = await makePage();
    document.querySelector('#tabs input[data-tab-id="1"]').click();
    document.querySelector("#site-picker summary").click(); await waitForToggle();
    document.querySelector('#site-filter [data-value="other.test"]').click();
    page.navigation.onBeforeNavigate.emit({ tabId: 2, frameId: 0, url: page.values[1].url });
    page.values[1].hidden = true;
    page.events.onUpdated.emit(2, { hidden: true }, { ...page.values[1] });
    await waitForRefresh();
    assert.isFalse(document.documentElement.outerHTML.includes("other.test"));
    document.querySelector("#copy-tab-links").click(); await waitForToggle();
    assert.isTrue(document.querySelector("#scope-dialog").open);
    assert.isTrue(document.querySelector("#scope-continue").disabled);
    document.querySelector("#scope-cancel").click();
  });

  for (const mode of ["失败", "重定向", "缺少完成事件", "同文档"]) {
    should(`${mode}后的浏览器快照可恢复标签，不遗留旧内容`, async () => {
      const page = await makePage(), scope = document.querySelector("#window-scope");
      scope.value = "2"; scope.dispatchEvent(new window.Event("change", { bubbles: true }));
      document.querySelector("#site-picker summary").click(); await waitForToggle();
      document.querySelector('#site-filter [data-value="same.test"]').click();
      if (mode === "同文档") {
        Object.assign(page.values[2], { url: "https://same.test:9443/c#next", title: "同文档新标题" });
        page.navigation.onHistoryStateUpdated.emit({ tabId: 3, frameId: 0, url: page.values[2].url });
      } else {
        page.navigation.onBeforeNavigate.emit({ tabId: 3, frameId: 0, url: page.values[2].url });
        page.values[2].status = "loading";
        page.events.onUpdated.emit(3, { status: "loading" }, { ...page.values[2] });
        await waitForRefresh();
        assert.equal("2", scope.value);
        assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
        assert.isFalse(document.documentElement.outerHTML.includes("same.test:9443/c"));
        assert.equal("0 / 1", document.querySelector("#tab-list-total").textContent);
        if (mode === "失败") {
          Object.assign(page.values[2], { status: "complete", title: "失败后恢复" });
          page.navigation.onErrorOccurred.emit({ tabId: 3, frameId: 0, error: "synthetic" });
        } else {
          Object.assign(page.values[2], { url: mode === "重定向" ? "https://redirect.test/" : "https://same.test:9443/c",
            title: mode === "重定向" ? "重定向结果" : "缺少完成事件的结果" });
          if (mode === "重定向") page.values[2].status = "complete";
          else delete page.values[2].status;
          page.navigation.onCommitted.emit({ tabId: 3, frameId: 0, url: page.values[2].url });
        }
      }
      await waitForRefresh();
      assert.equal("2", scope.value);
      assert.equal("same.test", document.querySelector("#site-filter-label").textContent);
      if (mode === "重定向") {
        assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
        document.querySelector("#site-picker summary").click(); await waitForToggle();
        document.querySelector('#site-filter [data-value="all"]').click();
      }
      const expected = { "失败": "失败后恢复", "重定向": "重定向结果", "缺少完成事件": "缺少完成事件的结果", "同文档": "同文档新标题" }[mode];
      assert.equal(expected, document.querySelector('#tabs [data-action="activate"]').textContent);
    });
  }

  for (const outcome of ["成功", "失败"]) {
    should(`较新查询已成功时较旧查询晚${outcome}不能覆盖结果`, async () => {
      const page = await makePage(), pending = [], original = page.api.tabs.query;
      page.api.tabs.query = () => {
        const captured = page.values.map((tab) => ({ ...tab }));
        return new Promise((resolve, reject) => pending.push({ captured, resolve, reject }));
      };
      const changeTitle = (value) => {
        page.values[0].title = value;
        page.events.onUpdated.emit(1, { title: value }, { ...page.values[0] });
      };
      try {
        changeTitle("较旧标题"); await waitForCondition(() => pending.length >= 1);
        changeTitle("较新标题"); await waitForCondition(() => pending.length >= 2);
        pending[1].resolve(pending[1].captured);
        await waitForCondition(() => document.querySelector('#tabs [data-tab-id="1"][data-action="activate"]')?.textContent === "较新标题");
        if (outcome === "成功") pending[0].resolve(pending[0].captured);
        else pending[0].reject(new Error("synthetic failure"));
        await waitForToggle();
        assert.equal("较新标题", document.querySelector('#tabs [data-tab-id="1"][data-action="activate"]').textContent);
        assert.isFalse(document.querySelector("#tab-list-status").textContent.includes("tabManageContextUnavailable"));
      } finally {
        page.api.tabs.query = original;
        for (const query of pending) query.resolve(query.captured);
        await waitForRefresh();
      }
    });
  }

  should("较新查询失败清空状态后，较旧同代成功不能恢复旧内容", async () => {
    const page = await makePage(), pending = [], original = page.api.tabs.query;
    page.api.tabs.query = () => {
      const captured = page.values.map((tab) => ({ ...tab }));
      return new Promise((resolve, reject) => pending.push({ captured, resolve, reject }));
    };
    const changeTitle = (value) => {
      page.values[0].title = value;
      page.events.onUpdated.emit(1, { title: value }, { ...page.values[0] });
    };
    try {
      changeTitle("旧查询内容"); await waitForCondition(() => pending.length >= 1);
      changeTitle("新查询内容"); await waitForCondition(() => pending.length >= 2);
      pending[1].reject(new Error("synthetic failure"));
      await waitForCondition(() => document.querySelector("#tab-list-status").textContent === "tabManageContextUnavailable");
      assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
      pending[0].resolve(pending[0].captured); await waitForToggle();
      assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
      assert.equal("tabManageContextUnavailable", document.querySelector("#tab-list-status").textContent);
      page.api.tabs.query = original;
      page.events.onCreated.emit({ id: 200 });
      await waitForCondition(() => Boolean(document.querySelector('#tabs [data-tab-id="1"]')));
    } finally {
      page.api.tabs.query = original;
      for (const query of pending) query.resolve(query.captured);
      await waitForRefresh();
    }
  });

  should("管理页加载自己的标题和状态不重复查询，完整快照发现隐藏时马上清空", async () => {
    const { api, events, own } = await makePage();
    const query = api.tabs.query;
    let queries = 0;
    api.tabs.query = () => { queries++; return query(); };
    events.onUpdated.emit(own.id, { status: "complete" }, own);
    events.onUpdated.emit(own.id, { title: "标签管理" }, own);
    await waitForRefresh();
    assert.equal(0, queries);
    assert.equal(3, document.querySelectorAll("#tabs .tab-row").length);
    events.onUpdated.emit(own.id, { title: "标签管理" }, { ...own, hidden: true });
    assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
    assert.isFalse(document.documentElement.outerHTML.includes("same.test:8443/a"));
  });

  should("等待语言主题时其他标签变化不提前查列表，脱离原窗口后迟到结果不恢复列表", async () => {
    let release;
    const appearanceReady = new Promise((resolve) => { release = resolve; });
    let queries = 0;
    const page = await makePage({ appearanceReady, async duringInit(api, own) {
      const query = api.tabs.query;
      api.tabs.query = () => { queries++; return query(); };
      await waitForToggle();
      api.tabs.onCreated.emit({ id: 10, windowId: 1 });
      await waitForRefresh();
      api.tabs.onDetached.emit(own.id, { oldWindowId: 1 });
      release();
    } });
    assert.equal(0, queries);
    assert.equal(0, document.querySelectorAll("#tabs .tab-row").length);
    assert.equal([], page.requests);
  });

  should("管理页跨隐私窗口后旧查询不能恢复内容且后续刷新仍可调度", async () => {
    const page = await makePage(), original = page.api.tabs.query;
    let release;
    page.api.tabs.query = () => {
      const captured = page.values.map((tab) => ({ ...tab }));
      return new Promise((resolve) => { release = () => resolve(captured); });
    };
    page.events.onMoved.emit(1, { windowId: 1 });
    await waitForCondition(() => Boolean(release));
    page.events.onMoved.emit(1, { windowId: 1 });
    page.events.onDetached.emit(99, { oldWindowId: 1 });
    assert.isFalse(document.documentElement.outerHTML.includes("same.test:8443/a"));
    page.own.windowId = 3; page.own.incognito = true;
    page.values[3].windowId = 3;
    page.api.tabs.query = original;
    page.events.onAttached.emit(99, { newWindowId: 3 });
    await waitForCondition(() => document.querySelector("#tabs").textContent.includes("private-title"));
    release(); await waitForToggle();
    assert.isFalse(document.documentElement.outerHTML.includes("same.test:8443/a"));
    page.values[3].title = "private-new-title";
    page.events.onUpdated.emit(4, { title: page.values[3].title }, { ...page.values[3] });
    await waitForCondition(() => document.querySelector("#tabs").textContent.includes("private-new-title"));
    assert.isFalse(document.documentElement.outerHTML.includes("other.test/b"));
  });

});

context("BrowserToolbox tab list 标题通知", () => {
  const row = (id) => document.querySelector(`#tabs li[data-tab-id="${id}"]`);
  const title = (id) => row(id)?.querySelector('[data-action="activate"]').textContent;
  function checkTitle(id, expected) {
    assert.equal(expected, title(id));
    assert.equal(`markdownSelectTab: ${expected}`, row(id).querySelector("input").getAttribute("aria-label"));
    assert.equal(`tabManageRowActions: ${expected}`, row(id).querySelector("summary").getAttribute("aria-label"));
  }
  function rename(page, tab, value) {
    tab.title = value;
    page.events.onUpdated.emit(tab.id, { title: value }, { ...tab });
  }

  // 原替身在查询发起时复制快照，只控制交付顺序。另一行的标记只随快照到达。
  const pending = [];
  function holdQueries(page) {
    const query = page.api.tabs.query;
    stub(page.api.tabs, "query", () => {
      const result = query();
      return new Promise((resolve) => pending.push(() => resolve(result)));
    });
  }
  teardown(() => {
    unloadPage();
    for (const release of pending.splice(0)) release();
  });

  should("普通行标题同步更新三处并保留原菜单、节点与焦点", async () => {
    const page = await makePage(), first = row(1), main = document.querySelector(".tab-list-main");
    const controls = [...first.querySelectorAll("input, button, details, summary")];
    checkTitle(1, "一");
    for (const [raw, visible] of [["  改名  ", "改名"], ["一", "一"]]) {
      rename(page, page.values[0], raw);
      checkTitle(1, visible);
      assert.isFalse(first.querySelector(".tab-row-menu"));
    }
    const menu = openRowMenu(first), actions = [...menu.querySelectorAll("button")];
    const original = [...controls, menu.querySelector(".tab-row-menu"), ...actions];
    actions[1].focus();
    assert.isTrue(document.activeElement === actions[1]);
    main.scrollTop = 120;
    rename(page, page.values[0], "菜单内改名");
    checkTitle(1, "菜单内改名");
    assert.isTrue(row(1) === first && menu.open && document.activeElement === actions[1]);
    const current = first.querySelectorAll("input, button, details, summary, .tab-row-menu");
    assert.equal(original.length, current.length);
    assert.isTrue(original.every((node, i) => node.isConnected && current[i] === node));
    assert.equal(["copy-url", "copy-title", "copy-markdown"], actions.map((button) => button.dataset.action));
    assert.equal(["tabManageCopyUrl", "tabManageCopyTitle", "tabManageCopyMarkdown"], actions.map((button) => button.textContent));
    assert.isTrue(actions.every((button) => button.dataset.tabId === "1" && !button.disabled));
    assert.isFalse(first.querySelector("input").checked || first.querySelector("input").disabled);
    assert.equal(page.values[0].url, first.querySelector(".tab-row-url").textContent);
    assert.equal(120, main.scrollTop);
    assert.isFalse(row(2).querySelector(".tab-row-menu"));
  });

  should("通知之后才发起的查询可将三处标题恢复为先前的值", async () => {
    const page = await makePage(), first = row(1);
    page.values[1].title = "权威查询已提交";
    rename(page, { ...page.values[0] }, "暂时标题");
    checkTitle(1, "暂时标题");
    await waitForCondition(() => title(2) === "权威查询已提交");
    assert.isTrue(row(1) === first);
    checkTitle(1, "一");
  });

  for (const early of [true, false]) {
    should(`改名前已在途的快照${early ? "先" : "后"}返回不覆盖新标题`, async () => {
      const page = await makePage();
      holdQueries(page);
      page.values[1].title = "旧查询标记";
      rename(page, page.values[0], "旧标题");
      await waitForCondition(() => pending.length === 1);
      page.values[1].title = "新查询标记";
      rename(page, page.values[0], "新标题");
      checkTitle(1, "新标题");
      await waitForCondition(() => pending.length === 2);
      if (early) {
        pending[0]();
        await waitForCondition(() => title(2) === "旧查询标记");
        checkTitle(1, "新标题");
      }
      pending[1]();
      await waitForCondition(() => title(2) === "新查询标记");
      if (!early) { pending[0](); await waitForToggle(); }
      checkTitle(2, "新查询标记");
      checkTitle(1, "新标题");
    });
  }

  // 同步写入又撤回的值也会留在属性旧值、旧文本或被移除的节点中。
  async function withoutExposure(pattern, update) {
    const records = [], observer = new MutationObserver((batch) => records.push(...batch));
    observer.observe(document.body, { subtree: true, childList: true,
      characterData: true, characterDataOldValue: true, attributes: true, attributeOldValue: true });
    try {
      await update();
      records.push(...observer.takeRecords());
    } finally { observer.disconnect(); }
    assert.isFalse(pattern.test(document.body.outerHTML));
    for (const record of records) {
      assert.isFalse(pattern.test(record.oldValue || ""));
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        assert.isFalse(pattern.test(node.outerHTML ?? node.textContent));
      }
    }
  }

  for (const conflict of ["编号", "标题"]) {
    should(`快照${conflict}冲突时重绘也不显示未核实的标题`, async () => {
      const page = await makePage();
      holdQueries(page);
      const snapshot = { ...page.values[0], title: "未核通知" };
      if (conflict === "编号") snapshot.id = 2;
      else snapshot.title = "未核快照";
      page.values[0].title = "查询确认";
      await withoutExposure(/未核/, async () => {
        page.events.onUpdated.emit(1, { title: "未核通知" }, snapshot);
        assert.isFalse(document.body.outerHTML.includes("未核"));
        await waitForCondition(() => pending.length === 1);
        document.querySelector("#group-window").click();
        assert.isFalse(document.body.outerHTML.includes("未核"));
        pending[0]();
        await waitForCondition(() => title(1) === "查询确认");
        checkTitle(1, "查询确认");
        checkTitle(2, "二");
      });
    });
  }

  for (const hidden of [true, false]) {
    should(`标题冲突不能阻止${hidden ? "隐藏" : "待导航"}撤旧，旧查询不能恢复授权`, async () => {
      const page = await makePage(), tab = page.values[0];
      row(1).querySelector("input").click();
      holdQueries(page);
      page.events.onMoved.emit(2);
      await waitForCondition(() => pending.length === 1);
      if (hidden) tab.hidden = true;
      else tab.pendingUrl = "https://destination.test/new";
      page.values[1].title = "撤旧后回读";
      await withoutExposure(/未核|destination\.test/, async () => {
        page.events.onUpdated.emit(1, { title: "未核通知" }, { ...tab, title: "未核快照" });
        const checkRevoked = () => {
          assert.isFalse(document.body.outerHTML.includes("same.test:8443/a") || title(1) === "一");
          const selection = document.querySelector("#selected-tabs li");
          if (hidden) { assert.isFalse(row(1)); assert.isFalse(selection); }
          else assert.equal("true", selection.dataset.excluded);
        };
        checkRevoked();
        pending[0](); await waitForToggle();
        checkRevoked();
        await waitForCondition(() => pending.length === 2);
        pending[1]();
        await waitForCondition(() => title(2) === "撤旧后回读");
        checkRevoked();
        if (!hidden) {
          checkTitle(1, "untitledTab");
          assert.equal(3, openRowMenu(row(1)).querySelectorAll("button:disabled").length);
        }
      });
    });
  }

  should("敏感标题回退到含端口的安全主机，两行重复标识与组数一起撤销和恢复", async () => {
    const page = await makePage({ extraTabs: [
      { id: 10, windowId: 1, incognito: false, index: 2, status: "complete", title: "同伴", url: "https://same.test:8443/a" },
    ] });
    function checkGroup(value, count) {
      checkTitle(1, value);
      assert.equal(`tabManageDuplicates ${count}`, document.querySelector("#view-duplicates").textContent);
      for (const id of [1, 10]) assert.equal(count, row(id).querySelectorAll('.tab-badge[data-type="duplicate"]').length);
    }
    checkGroup("一", 1);
    await withoutExposure(/不可回显/, async () => {
      page.values[1].title = "复核完成";
      rename(page, page.values[0], "不可回显\u202e");
      if (title(1) === "一") checkGroup("一", 1);
      else checkGroup("same.test:8443", 0);
      await waitForCondition(() => title(2) === "复核完成");
      checkGroup("same.test:8443", 0);
      page.values[1].title = "恢复完成";
      rename(page, page.values[0], "已恢复");
      if (title(1) === "已恢复") checkGroup("已恢复", 1);
      else checkGroup("same.test:8443", 0);
      await waitForCondition(() => title(2) === "恢复完成");
      checkGroup("已恢复", 1);
    });
  });

  should("受限页和签名链接改名不泄露原值，保持各自操作权限", async () => {
    const settings = { id: 10, windowId: 1, incognito: false, index: 2, status: "complete", title: "设置", url: "chrome://settings/" };
    const signed = { ...settings, id: 11, index: 3, title: "文件", url: "https://files.test/?X-Amz-Signature=FAKE-SIGNATURE" };
    const page = await makePage({ extraTabs: [settings, signed] });
    const menu = openRowMenu(row(10));
    page.values[1].title = "权限复核";
    await withoutExposure(/chrome:\/\/settings|FAKE-SIGNATURE|签名原文/, async () => {
      rename(page, settings, settings.url);
      rename(page, signed, "签名原文");
      await waitForCondition(() => title(2) === "权限复核");
      assert.isTrue(row(10).querySelector("input").disabled);
      assert.isTrue(row(10).querySelector('.tab-site-mark[data-restricted="true"] svg'));
      assert.isTrue(menu.isConnected && menu.open);
      assert.equal(3, menu.querySelectorAll("button:disabled").length);
      assert.isFalse(row(11).querySelector("input").disabled);
      assert.isTrue(row(11).querySelector('.tab-badge[data-type="signature"]'));
    });
  });

  should("已选非活动行改名保留顺序和移除名称，按标题筛选仍可移出再移入", async () => {
    const page = await makePage(), tab = page.values[0];
    row(3).querySelector("input").click();
    row(1).querySelector("input").click();
    const selected = () => document.querySelector('#selected-tabs button[data-remove-tab-id="1"]');
    const checkSelection = (value) => {
      checkTitle(1, value);
      assert.isTrue(row(1).querySelector("input").checked);
      assert.equal("#02", row(1).querySelector(".tab-number").textContent);
      assert.equal(["三", value], [...document.querySelectorAll("#selected-tabs strong")].map((node) => node.textContent));
      assert.equal(`markdownRemoveSelected: ${value}`, selected().getAttribute("aria-label"));
    };
    page.values[1].title = "选择复核";
    rename(page, tab, "专题初稿");
    checkSelection(title(1));
    await waitForCondition(() => title(2) === "选择复核");
    checkSelection("专题初稿");
    const query = document.querySelector("#query");
    query.focus(); query.value = "专题"; query.dispatchEvent(new document.defaultView.Event("input"));
    assert.equal("1", document.querySelector("#matching-count").textContent);
    rename(page, tab, "其他");
    assert.isFalse(row(1));
    assert.isTrue(selected());
    assert.equal("0", document.querySelector("#matching-count").textContent);
    rename(page, tab, "专题定稿");
    assert.isTrue(document.activeElement === query);
    assert.equal("1", document.querySelector("#matching-count").textContent);
    checkTitle(1, "专题定稿");
    assert.isTrue(row(1).querySelector("input").checked);
  });

  should("未选活动行改名保持窗口组摘要与行标题一致", async () => {
    const active = { id: 10, windowId: 1, incognito: false, index: 2, active: true, status: "complete", title: "当前页", url: "https://active.test/" };
    const page = await makePage({ extraTabs: [active] });
    const subtitle = () => document.querySelector("#tabs .tab-group-subtitle").textContent;
    assert.equal(" · Active tab: 当前页", subtitle());
    page.values[1].title = "活动复核";
    rename(page, active, "改名后的当前页");
    assert.equal(` · Active tab: ${title(10)}`, subtitle());
    await waitForCondition(() => title(2) === "活动复核");
    checkTitle(10, "改名后的当前页");
    assert.equal(" · Active tab: 改名后的当前页", subtitle());
  });
});
