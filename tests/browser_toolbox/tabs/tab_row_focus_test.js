// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  canKeepLoadingRow,
  loadingPlaceholder,
  selectableTab,
  updateSelection,
} from "../../../pages/tab_list/model.js";

const position = { id: 7, windowId: 1, incognito: false, index: 3, hidden: false, active: false };
const restricted = { ...position, url: "about:blank", status: "complete" };
const website = { ...restricted, url: "https://example.test/", title: "旧标题" };
const pending = { ...website, pendingUrl: restricted.url };
const placeholder = loadingPlaceholder(pending);
const navigation = { tabId: position.id, frameId: 0, url: restricted.url };

Deno.test("加载中或状态仍为完成但待跳转到空白页时，查询只保留位置和加载状态", () => {
  for (const source of [
    pending,
    { ...website, status: "loading" },
    { ...restricted, pendingUrl: website.url },
    { ...pending, status: "loading", favIconUrl: website.url, cookieStoreId: "旧容器" },
  ]) {
    assert.deepEqual(loadingPlaceholder(source), { ...position, status: "loading" });
  }
  assert.equal(loadingPlaceholder(restricted), null);
  assert.equal(loadingPlaceholder(website), null);
});

Deno.test("顶层导航与标签更新交错到达，只允许沿用空占位行，不能并入通知内容", () => {
  const update = { tab: pending };
  const commit = { navigation };
  const complete = { tab: restricted };
  for (const order of [[update, commit, complete], [commit, update, complete], [complete, commit]]) {
    const row = loadingPlaceholder(pending);
    for (const event of order) {
      assert.equal(canKeepLoadingRow(row, event), true);
      assert.deepEqual(row, { ...position, status: "loading" });
      assert.equal(selectableTab(row), false);
    }
  }
});

Deno.test("受限行从加载占位到提交保留菜单入口，期间始终不可勾选或复制", () => {
  const selected = new Map();
  for (const tab of [
    { ...placeholder, pendingUrl: "about:blank" },
    { ...placeholder, url: "about:blank" },
    restricted,
    { ...restricted, url: "chrome://settings/" },
  ]) {
    assert.equal(canKeepLoadingRow(placeholder, { tab }), true);
    assert.equal(selectableTab(tab), false);
    updateSelection(selected, [tab], true, () => 0);
    assert.equal(selected.size, 0);
  }
});

Deno.test("旧行已有文档内容或新来源可操作时不能保留原来的菜单入口", () => {
  for (const known of [
    restricted,
    website,
    { ...placeholder, title: "旧标题" },
    { ...placeholder, url: website.url },
    { ...placeholder, pendingUrl: website.url },
    { ...placeholder, pendingUrl: restricted.url },
  ]) {
    assert.equal(canKeepLoadingRow(known, { tab: restricted }), false);
    assert.equal(canKeepLoadingRow(known, { navigation }), false);
  }
  assert.equal(canKeepLoadingRow(placeholder, { tab: website }), false);
  assert.equal(canKeepLoadingRow(placeholder, { navigation: { ...navigation, url: website.url } }), false);
});

Deno.test("缺失快照、标签替换、换窗、隐藏或隐私环境改变时不能保留占位行", () => {
  assert.equal(canKeepLoadingRow(undefined, { tab: restricted }), false);
  assert.equal(canKeepLoadingRow(placeholder, undefined), false);
  for (const change of [{ id: 8 }, { windowId: 2 }, { hidden: true }, { incognito: true }]) {
    assert.equal(canKeepLoadingRow(placeholder, { tab: { ...restricted, ...change } }), false);
  }
  for (const change of [{ tabId: 8 }, { frameId: 1 }]) {
    assert.equal(canKeepLoadingRow(placeholder, { navigation: { ...navigation, ...change } }), false);
  }
  assert.equal(canKeepLoadingRow({ ...placeholder, hidden: true }, { navigation }), false);
});
