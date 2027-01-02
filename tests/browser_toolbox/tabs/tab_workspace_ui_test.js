// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { mountWorkspace } from "../../../pages/tab_list/workspace.js";
import { WORKSPACE_KEY } from "../../../pages/tab_list/workspace_data.js";
import { eventSource, fixture, tab } from "./tab_workspace_fixture.js";

async function waitFor(test) {
  for (let n = 0; n < 80; n++) {
    if (test()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("模拟工作区未进入预期状态");
}

async function withDialog(test, { sources, privateMode = false } = {}) {
  const model = fixture(sources);
  const { state, api, isPrivate } = model;
  state.private = privateMode;
  const dom = new JSDOM('<main class="tab-list-shell"><div id="workspace-actions"></div></main>');
  const doc = dom.window.document;
  const $ = (selector) => doc.querySelector(selector);
  const $$ = (selector) => [...doc.querySelectorAll(selector)];
  // jsdom 没有原生模态实现，只模拟打开标记与关闭事件。
  const dialogProto = dom.window.HTMLDialogElement.prototype;
  dialogProto.showModal = function () {
    this.open = true;
  };
  dialogProto.close = function () {
    this.open = false;
    this.dispatchEvent(new dom.window.Event("close"));
  };
  let selection = state.sources;
  const message = (key, values = {}) => key + Object.values(values).join(",");
  const mount = mountWorkspace({
    root: $("#workspace-actions"),
    getSelection: () => Promise.resolve(selection),
    message,
    api,
    isPrivate,
  });
  function click(selector) {
    assert($(selector), selector);
    $(selector).click();
  }
  const idle = () => waitFor(() => $("#workspace-dialog[open]") && !$(".tw-panel[aria-busy]"));
  const open = async () => {
    click("#tab-workspaces");
    await idle();
  };
  const act = async (selector) => {
    click(selector);
    await idle();
  };
  try {
    await test({
      ...model,
      dom,
      doc,
      $,
      $$,
      click,
      idle,
      open,
      act,
      mount,
      select: (value) => {
        selection = value;
      },
    });
  } finally {
    mount.destroy();
    dom.window.close();
  }
}

Deno.test("工作区入口懒加载，本地样式只装一次，无痕不挂载可用菜单", async () => {
  await withDialog(async ({ $, $$, state, click }) => {
    assert.equal(state.reads, 0);
    assert.equal($$("link#workspace-styles").length, 1);
    assert.match($("#workspace-styles").href, /\/pages\/tab_list\/workspace\.css$/);
    assert.equal($("#tab-workspaces").disabled, true);
    assert.equal($("#tab-workspaces").title, "tabWorkspacePrivate");
    click("#tab-workspaces");
    await Promise.resolve();
    assert.equal($("#workspace-dialog"), null);
    assert.equal(state.reads, 0);
  }, { privateMode: true });
});

for (const operation of ["保存", "更名", "删除"]) {
  for (const change of ["混入异常组", "更改正常组", "改回界面旧值"]) {
    Deno.test(`普通${operation}写前最后一次窗口复核时跨页${change}，禁止覆盖并提示刷新`, async () => {
      await withDialog(async ({ api, state, $, doc, open, act, click, idle }) => {
        const { healthy, invalid } = mixedGroups(api, state);
        const another = { id: crypto.randomUUID(), name: "另一组", urls: [tab(4).url] };
        state.local[WORKSPACE_KEY] = change === "改回界面旧值" ? [healthy, another] : [healthy];
        await open();
        if (operation === "保存") {
          await act("#workspace-new");
        } else {
          await act("[data-workspace-action=preview]");
          await act(operation === "更名" ? "#workspace-rename" : "#workspace-delete");
        }
        if (operation !== "删除") $("#workspace-name").value = "本页资料";

        // 锁内读完清单后，第一次窗口检查属于 readRaw，第二次才是 write 的写前复核。
        const reads = state.reads;
        const pending = Promise.withResolvers();
        const get = api.windows.get;
        let checks = 0;
        api.windows.get = (id) => {
          const current = get(id);
          if (state.reads > reads && ++checks === 2) return pending.promise.then(() => current);
          return current;
        };
        const latest = change === "混入异常组"
          ? [healthy, invalid]
          : change === "改回界面旧值"
          ? [healthy, another]
          : [{ ...healthy, name: "另一页资料" }];
        // 模拟尚未收到第一次通知。锁内读到中间状态，写前另一页又恢复了原名。
        if (change === "改回界面旧值") {
          state.local[WORKSPACE_KEY] = [healthy, { ...another, name: "临时名称" }];
        }
        const oldValue = structuredClone(state.local[WORKSPACE_KEY]);
        click(operation === "删除" ? "#workspace-confirm-delete" : "#workspace-save");
        try {
          await waitFor(() => checks === 2);
          assert($(".tw-panel[aria-busy]"));
          assert.equal(state.writes, 0);
          state.local[WORKSPACE_KEY] = structuredClone(latest);
          api.storage.onChanged.emit({
            [WORKSPACE_KEY]: { oldValue, newValue: structuredClone(latest) },
          }, "local");
        } finally {
          pending.resolve();
        }
        await idle();
        assert.equal(state.writes, 0);
        assert.deepEqual(state.local[WORKSPACE_KEY], latest);
        assert.match($("#workspace-status").textContent, /^tabWorkspaceChanged/);
        assert($("#workspace-refresh"));
        assert.equal(doc.activeElement, $("#workspace-refresh"));
        assert.equal($("#workspace-items, #workspace-save, #workspace-confirm-delete"), null);
        assert.equal(state.listeners.size, 0);
        assert.equal(state.created.length, 0);
        await act("#workspace-refresh");
        assert.equal($("#workspace-list bdi").textContent, latest[0].name);
        assert.equal($("#workspace-new").disabled, change === "混入异常组");
        assert.doesNotMatch($("#workspace-dialog").outerHTML, /不应展示的名称|excluded\.test|synthetic/);
        assert(!$("#workspace-dialog").outerHTML.includes(invalid.id));
        assert.equal(state.writes, 0);
        assert.deepEqual(state.local[WORKSPACE_KEY], latest);
      });
    });
  }
}

Deno.test("工作区界面取消、无选择或无可用页时不写入，来源重载后即刻清除原地址", async () => {
  await withDialog(async ({ $, state, open, act, select }) => {
    assert.equal(state.reads, 0);
    await open();
    assert.equal(state.reads, 1);
    select(null);
    await act("#workspace-new");
    assert.equal($("#workspace-status").textContent, "");
    select([]);
    await act("#workspace-new");
    assert.match($("#workspace-status").textContent, /^tabWorkspaceNoSelection/);
    select([tab(3, "https://test.invalid/?token=synthetic")]);
    await act("#workspace-new");
    assert.match($("#workspace-status").textContent, /^tabWorkspaceNoSafeTabs/);
    assert(!$("#workspace-dialog").textContent.includes("synthetic"));
    select(state.sources);
    await act("#workspace-new");
    assert.equal(state.listeners.size, 1);
    for (const listener of state.listeners) listener(1, { status: "loading" }, tab(1));
    assert.equal(state.listeners.size, 0);
    assert.equal($("#workspace-save"), null);
    assert(!$("#workspace-dialog").textContent.includes(tab(1).url));
    assert.match($("#workspace-status").textContent, /^tabManageChanged/);
    assert.equal(state.writes, 0);
  });
});

Deno.test("全部或部分跳过时分列容器和其他原因，不展示被跳过的资料", async () => {
  const containers = [7, 8].map((id) =>
    tab(id, "https://excluded.test/" + id, {
      title: "不应出现的标题",
      cookieStoreId: "firefox-container-" + id,
    })
  );
  const unsafe = tab(9, "https://excluded.test/?token=synthetic");
  await withDialog(async ({ $, $$, open, act, select, state }) => {
    await open();
    assert.match($("#workspace-dialog").textContent, /tabWorkspaceLocal50/);
    const dialog = () => $("#workspace-dialog").outerHTML;
    for (const selection of [containers, [...containers, unsafe]]) {
      select(selection);
      await act("#workspace-new");
      const extra = selection.includes(unsafe) ? " tabWorkspaceReviewSkipped1" : "";
      assert.equal(
        $("#workspace-status").textContent,
        "tabWorkspaceNoSafeTabs tabWorkspaceReviewContainers2" + extra,
      );
      assert.equal($("#workspace-save"), null);
      assert.doesNotMatch(dialog(), /excluded\.test|不应出现的标题|firefox-container/);
    }
    select([...containers, unsafe, tab(1), tab(2, tab(1).url)]);
    await act("#workspace-new");
    assert.match(
      $("#workspace-dialog").textContent,
      /tabWorkspaceReviewContainers2 tabWorkspaceReviewSkipped1 tabWorkspaceReviewDuplicates1/,
    );
    assert.equal($$("#workspace-items input").length, 1);
    assert.doesNotMatch(dialog(), /excluded\.test|不应出现的标题|firefox-container/);
    assert.equal(state.writes, 0);
  });
});

Deno.test("复选、回车保存、重命名、按需恢复、二次确认删除与焦点归还", async () => {
  const sources = [
    tab(3),
    tab(2),
    tab(1),
    tab(4, tab(2).url),
    tab(5, "https://test.invalid/?token=synthetic"),
  ];
  await withDialog(async ({ $, $$, doc, dom, state, open, act, click, idle }) => {
    await open();
    await act("#workspace-new");
    assert.equal(doc.activeElement, $("#workspace-name"));
    assert.equal($$("#workspace-items input").length, 3);
    assert.equal($$("#workspace-items a, #workspace-items img").length, 0);
    assert(!$("#workspace-dialog").textContent.includes("synthetic"));
    assert(!$("#workspace-dialog").textContent.includes(sources[0].title));
    click("#workspace-all");
    assert($("#workspace-save").disabled);
    click("#workspace-all");
    $$("#workspace-items input")[1].click();
    assert($("#workspace-all").indeterminate);
    $("#workspace-name").value = "<b>阅读</b>";
    $("#workspace-name").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter" }));
    await idle();
    assert.equal(state.writes, 1);
    assert.equal(state.listeners.size, 0);
    assert.equal(state.created.length, 0);
    assert.deepEqual(state.local[WORKSPACE_KEY][0].urls, [tab(3).url, tab(1).url]);
    assert.equal($("#workspace-list b"), null);
    assert.equal($("#workspace-list bdi").textContent, "<b>阅读</b>");
    const preview = "[data-workspace-action=preview]";
    await act(preview);
    assert($("#workspace-restore").disabled);
    await act("#workspace-rename");
    $("#workspace-name").value = "资料";
    await act("#workspace-save");
    assert.equal(state.local[WORKSPACE_KEY][0].name, "资料");
    state.live.clear();
    await act(preview);
    assert.equal(state.created.length, 0);
    $$("#workspace-items input")[0].click();
    click("#workspace-restore");
    click("#workspace-restore");
    await idle();
    assert.deepEqual(state.created, [{ url: tab(1).url, active: false, windowId: 1 }]);
    assert.equal($$("#workspace-items input")[0].disabled, false);
    assert.equal($$("#workspace-items input")[1].disabled, true);
    assert.match($("#workspace-status").textContent, /^tabWorkspaceResult/);
    await act("#workspace-delete");
    assert.equal(doc.activeElement, $("#workspace-cancel"));
    assert(state.local[WORKSPACE_KEY]);
    await act("#workspace-cancel");
    await act("#workspace-delete");
    await act("#workspace-confirm-delete");
    assert.deepEqual(state.local, {});
    assert.equal(state.live.size, 1);
    click("#workspace-close");
    assert.equal($("#workspace-dialog"), null);
    assert.equal(doc.activeElement, $("#tab-workspaces"));
    await open();
    $("#workspace-dialog").dispatchEvent(new dom.window.Event("cancel", { cancelable: true }));
    assert.equal($("#workspace-dialog"), null);
    assert.equal($$("link#workspace-styles").length, 1);
  }, { sources });
});

Deno.test("销毁工作区后迟到的选择结果不会重建弹窗或写入本机", async () => {
  await withDialog(async ({ $, open, select, state, mount, click }) => {
    await open();
    const pending = Promise.withResolvers();
    select(pending.promise);
    click("#workspace-new");
    mount.destroy();
    pending.resolve(state.sources);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal($("#workspace-dialog"), null);
    assert.equal($("#tab-workspaces"), null);
    assert.equal(state.listeners.size, 0);
    assert.equal(state.writes, 0);
  });
});

Deno.test("创建请求已发出时关闭弹窗，不再读取新标签，也不重放剩余请求", async () => {
  await withDialog(async ({ api, state, save, open, act, click, $ }) => {
    await save();
    state.live.clear();
    await open();
    await act("[data-workspace-action=preview]");
    const pending = Promise.withResolvers();
    const create = api.tabs.create;
    let reads = 0;
    api.tabs.create = (details) => {
      create(details);
      return pending.promise;
    };
    api.tabs.get = () => {
      reads++;
      return Promise.resolve(tab(100));
    };
    click("#workspace-restore");
    await waitFor(() => state.created.length === 1);
    click("#workspace-close");
    pending.resolve({ id: 100 });
    await waitFor(() => state.listeners.size === 0);
    assert.equal($("#workspace-dialog"), null);
    assert.equal(reads, 0);
    assert.equal(state.created.length, 1);
  });
});

Deno.test("顶层同址导航撤销草稿，子框架和其他标签不影响，撤销后移除监听", async () => {
  await withDialog(async ({ api, state, $, act, open, doc }) => {
    api.webNavigation = {
      onBeforeNavigate: eventSource(),
      onCommitted: eventSource(),
      onHistoryStateUpdated: eventSource(),
      onReferenceFragmentUpdated: eventSource(),
    };
    await open();
    for (const event of Object.values(api.webNavigation)) {
      await act("#workspace-new");
      event.emit({ tabId: 1, frameId: 1 });
      event.emit({ tabId: 11, frameId: 0 });
      assert($("#workspace-save"));
      event.emit({ tabId: 1, frameId: 0, url: tab(1).url });
      assert(!$("#workspace-dialog").textContent.includes(tab(1).url));
      assert.equal($("#workspace-save"), null);
      assert.equal(doc.activeElement, $("#workspace-back"));
      assert.equal(state.listeners.size, 0);
      for (const source of Object.values(api.webNavigation)) assert.equal(source.size, 0);
      await act("#workspace-back");
    }
    assert.equal(state.writes, 0);
  });
});

Deno.test("仅有标题通知时也检查随附的完整标签，保存途中失效阻止发出写请求", async () => {
  await withDialog(async ({ api, state, $, act, open, click }) => {
    await open();
    for (
      const change of [
        { windowId: 2 },
        { pendingUrl: tab(3).url },
        { status: "loading" },
        { url: tab(8).url },
        { cookieStoreId: "firefox-container-1" },
      ]
    ) {
      await act("#workspace-new");
      const title = { title: "新名称" };
      api.tabs.onUpdated.emit(1, title, { ...tab(1), ...title });
      assert($("#workspace-save"));
      api.tabs.onUpdated.emit(1, title, { ...tab(1), ...title, ...change });
      assert.equal($("#workspace-items"), null);
      assert.match($("#workspace-status").textContent, /^tabManageChanged/);
      await act("#workspace-back");
    }
    await act("#workspace-new");
    const pending = Promise.withResolvers();
    const get = api.tabs.get;
    let waiting = false;
    api.tabs.get = (id) => {
      if (id !== 1) return get(id);
      waiting = true;
      return pending.promise;
    };
    click("#workspace-save");
    await waitFor(() => waiting);
    api.tabs.onDetached.emit(1);
    pending.resolve(tab(1));
    await waitFor(() => !$(".tw-panel[aria-busy]"));
    assert.equal(state.writes, 0);
    assert.equal(state.listeners.size, 0);
    assert(!$("#workspace-dialog").textContent.includes(tab(1).url));
  });
});

Deno.test("跨页删除立即撤下旧详情，忽略无关变化和本页正常写入的早晚通知", async () => {
  await withDialog(async ({ api, state, save, $, open, act, click, doc }) => {
    await save();
    api.storage.onChanged = eventSource();
    const stored = (newValue, area = "local") =>
      api.storage.onChanged.emit({ [WORKSPACE_KEY]: { newValue } }, area);
    const set = api.storage.local.set;
    api.storage.local.set = (patch) => {
      set(patch);
      stored(state.local[WORKSPACE_KEY]);
    };
    await open();
    assert.equal(api.storage.onChanged.size, 1);
    const preview = "[data-workspace-action=preview]";
    await act(preview);
    await act("#workspace-rename");
    $("#workspace-name").value = "新版资料";
    await act("#workspace-save");
    assert.equal($("#workspace-list bdi").textContent, "新版资料");
    await act(preview);
    stored(structuredClone(state.local[WORKSPACE_KEY]));
    stored(undefined, "sync");
    api.storage.onChanged.emit({ other: {} }, "local");
    assert($("#workspace-items"));
    delete state.local[WORKSPACE_KEY];
    stored(undefined);
    assert(!$("#workspace-dialog").textContent.includes("新版资料"));
    assert(!$("#workspace-dialog").textContent.includes(tab(1).url));
    assert.equal($("#workspace-restore"), null);
    assert.equal(doc.activeElement, $("#workspace-refresh"));
    assert.match($("#workspace-status").textContent, /^tabWorkspaceChanged/);
    await act("#workspace-refresh");
    assert.equal($(preview), null);
    click("#workspace-close");
    assert.equal(api.storage.onChanged.size, 0);
  });
});

Deno.test("恢复中清空本机工作区，不重放已发出的请求或继续打开余项", async () => {
  await withDialog(async ({ api, state, save, $, open, act }) => {
    await save();
    state.live.clear();
    api.storage.onChanged = eventSource();
    await open();
    await act("[data-workspace-action=preview]");
    const create = api.tabs.create;
    api.tabs.create = (details) => {
      const opened = create(details);
      delete state.local[WORKSPACE_KEY];
      api.storage.onChanged.emit({ [WORKSPACE_KEY]: {} }, "local");
      return opened;
    };
    await act("#workspace-restore");
    assert.equal(state.created.length, 1);
    assert.equal($("#workspace-items"), null);
    assert.match($("#workspace-status").textContent, /^tabWorkspaceChanged/);
    assert.equal(api.tabs.onUpdated.size, 0);
  });
});

Deno.test("暂存子集不回显已剔除地址，输入法组字期间回车不提交，同批敏感名称不能保存", async () => {
  const marker = "synthetic-shared-text";
  const sources = [
    tab(1, "https://a.test/?ticket=" + marker),
    tab(2, "https://b.test/" + marker),
    tab(3),
    tab(4),
  ];
  await withDialog(async ({ state, $, $$, doc, dom, open, act }) => {
    await open();
    await act("#workspace-new");
    assert(!$("#workspace-dialog").textContent.includes(marker));
    assert.equal($$("#workspace-items input").length, 2);
    $$("#workspace-items input")[0].click();
    const input = $("#workspace-name");
    input.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Enter", isComposing: true }),
    );
    assert.equal($(".tw-panel[aria-busy]"), null);
    input.value = marker;
    await act("#workspace-save");
    assert.equal(state.writes, 0);
    assert.equal(doc.activeElement, input);
    assert.match($("#workspace-status").textContent, /^tabWorkspaceInvalidName/);
    input.value = "新资料";
    await act("#workspace-save");
    assert.deepEqual(state.local[WORKSPACE_KEY][0].urls, [tab(4).url]);
    assert(!JSON.stringify(state.local).includes(marker));
  }, { sources });
});

const invalidAction = "[data-workspace-action=remove-invalid]";
const confirmInvalid = "#workspace-confirm-remove-invalid";
const cancelInvalid = "#workspace-cancel-remove-invalid";

function mixedGroups(api, state) {
  api.storage.onChanged = eventSource();
  const healthy = { id: crypto.randomUUID(), name: "可用资料", urls: [tab(3).url] };
  const invalid = {
    id: crypto.randomUUID(),
    name: "不应展示的名称",
    urls: ["https://excluded.test/?token=synthetic"],
  };
  state.local[WORKSPACE_KEY] = [healthy, invalid];
  return { healthy, invalid };
}

Deno.test("混合清单仅展示异常序号，禁止普通写入，正常组可预览和恢复", async () => {
  await withDialog(async ({ api, state, $, $$, open, act, click }) => {
    const { healthy, invalid } = mixedGroups(api, state);
    const hidden = () => {
      const html = $("#workspace-dialog").outerHTML;
      assert(!html.includes(invalid.id));
      assert(!html.includes(invalid.name));
      assert.doesNotMatch(html, /excluded\.test|synthetic/);
    };
    await open();
    hidden();
    assert.match($("#workspace-dialog").textContent, /tabWorkspaceIsolation1/);
    assert.equal($$("#workspace-list li").length, 2);
    assert.equal($$("#workspace-list [data-workspace-action=preview]").length, 1);
    assert.equal($$("#workspace-list " + invalidAction).length, 1);
    assert.match($$("#workspace-list li")[1].textContent, /tabWorkspaceInvalidGroup2/);
    assert($("#workspace-new").disabled);
    click("#workspace-new");
    assert.equal($("#workspace-save"), null);
    api.storage.onChanged.emit({
      [WORKSPACE_KEY]: { newValue: structuredClone(state.local[WORKSPACE_KEY]) },
    }, "local");
    await act("[data-workspace-action=preview]");
    hidden();
    assert.equal($("#workspace-heading").textContent, healthy.name);
    assert.equal($("#workspace-items bdi").textContent, healthy.urls[0]);
    assert.equal($("#workspace-rename, #workspace-delete"), null);
    assert.equal(state.created.length, 0);
    await act("#workspace-restore");
    assert.deepEqual(state.created, [{ url: healthy.urls[0], active: false, windowId: 1 }]);
    assert.equal(state.writes, 0);
    assert.deepEqual(state.local[WORKSPACE_KEY], [healthy, invalid]);
  });
});

Deno.test("异常删除先聚焦取消，旧按钮和重复确认无效，写后恢复普通操作", async () => {
  await withDialog(async ({ api, state, $, doc, open, act, idle }) => {
    const { healthy, invalid } = mixedGroups(api, state);
    const set = api.storage.local.set;
    api.storage.local.set = (patch) => {
      set(patch);
      api.storage.onChanged.emit({ [WORKSPACE_KEY]: { newValue: patch[WORKSPACE_KEY] } }, "local");
    };
    await open();
    const oldEntry = $(invalidAction);
    await act(invalidAction);
    assert.equal(doc.activeElement, $(cancelInvalid));
    assert.match($("#workspace-dialog").textContent, /tabWorkspaceConfirmRemoveInvalid2/);
    assert(!$("#workspace-dialog").outerHTML.includes(invalid.id));
    assert.doesNotMatch($("#workspace-dialog").outerHTML, /不应展示的名称|excluded\.test/);
    const oldConfirm = $(confirmInvalid);
    await act(cancelInvalid);
    oldEntry.click();
    assert.equal($(confirmInvalid), null);
    await act(invalidAction);
    oldConfirm.click();
    await idle();
    assert.equal(state.writes, 0);
    const confirm = $(confirmInvalid);
    confirm.click();
    confirm.click();
    await idle();
    confirm.click();
    await idle();
    assert.equal(state.writes, 1);
    assert.deepEqual(state.local[WORKSPACE_KEY], [healthy]);
    assert.equal($(invalidAction), null);
    assert.equal($("#workspace-new").disabled, false);
    await act("[data-workspace-action=preview]");
    assert($("#workspace-rename"));
    assert($("#workspace-delete"));
  });
});

Deno.test("异常确认时跨页更改立即撤销旧操作，即使仅异常内容改变也要刷新", async () => {
  await withDialog(async ({ api, state, $, open, act, idle }) => {
    const { invalid } = mixedGroups(api, state);
    await open();
    await act(invalidAction);
    const confirm = $(confirmInvalid);
    invalid.name = "其他资料";
    api.storage.onChanged.emit({
      [WORKSPACE_KEY]: { newValue: structuredClone(state.local[WORKSPACE_KEY]) },
    }, "local");
    assert.equal($(confirmInvalid), null);
    assert.match($("#workspace-status").textContent, /^tabWorkspaceChanged/);
    await act("#workspace-refresh");
    confirm.click();
    await idle();
    assert.equal(state.writes, 0);
    assert(!$("#workspace-dialog").outerHTML.includes(invalid.name));
  });
});

Deno.test("删除写前复查期间取消、关闭、跨页变化或确认按钮脱离均阻止写入", async () => {
  for (const reason of ["取消", "关闭", "变化", "脱离"]) {
    await withDialog(async ({ api, state, $, open, act, click, idle }) => {
      mixedGroups(api, state);
      await open();
      await act(invalidAction);
      const pending = Promise.withResolvers();
      const get = api.storage.local.get;
      let waiting = false;
      api.storage.local.get = (keys) => {
        const value = get(keys);
        waiting = true;
        return pending.promise.then(() => value);
      };
      const confirm = $(confirmInvalid);
      const panel = $(".tw-panel");
      confirm.click();
      await waitFor(() => waiting);
      if (reason === "取消") click(cancelInvalid);
      if (reason === "关闭") click("#workspace-close");
      if (reason === "脱离") confirm.remove();
      if (reason === "变化") {
        // 模拟通知早于存储回读，回读仍给出旧快照，必须依靠撤销回调阻止写入。
        api.storage.onChanged.emit({ [WORKSPACE_KEY]: {} }, "local");
      }
      pending.resolve();
      await waitFor(() => !panel.hasAttribute("aria-busy"));
      assert.equal($(confirmInvalid), null, reason);
      confirm.click();
      if (reason === "关闭") assert.equal($("#workspace-dialog"), null);
      else await idle();
      assert.equal(state.writes, 0, reason);
    });
  }
});

Deno.test("异常删除写入失败后只允许重新读取，旧确认不能重试", async () => {
  await withDialog(async ({ api, state, $, open, act, idle }) => {
    mixedGroups(api, state);
    let attempts = 0;
    api.storage.local.set = () => {
      attempts++;
      throw new Error("模拟写入失败");
    };
    await open();
    await act(invalidAction);
    const confirm = $(confirmInvalid);
    await act(confirmInvalid);
    assert.match($("#workspace-status").textContent, /^tabWorkspaceWriteFailed/);
    assert.equal($(confirmInvalid), null);
    await act("#workspace-refresh");
    await act(invalidAction);
    confirm.click();
    await idle();
    assert.equal(attempts, 1);
    assert.equal(state.writes, 0);
    assert.equal(state.local[WORKSPACE_KEY].length, 2);
  });
});

Deno.test("多个异常项只删除确认的那一项，剩余项按新序号重新确认", async () => {
  await withDialog(async ({ api, state, $, $$, open, act, idle }) => {
    const { healthy, invalid } = mixedGroups(api, state);
    const other = { id: crypto.randomUUID(), name: "另一异常项", urls: [] };
    state.local[WORKSPACE_KEY].unshift(other);
    await open();
    assert.match($("#workspace-dialog").textContent, /tabWorkspaceIsolation2/);
    const entries = $$(invalidAction);
    assert.equal(entries.length, 2);
    entries[1].click();
    await idle();
    assert.match($("#workspace-dialog").textContent, /tabWorkspaceConfirmRemoveInvalid3/);
    await act(confirmInvalid);
    assert.deepEqual(state.local[WORKSPACE_KEY], [other, healthy]);
    assert($("#workspace-new").disabled);
    assert.match($("#workspace-list").textContent, /tabWorkspaceInvalidGroup1/);
    assert.doesNotMatch($("#workspace-dialog").outerHTML, /另一异常项|不应展示的名称/);
    assert(!$("#workspace-dialog").outerHTML.includes(invalid.id));
    entries[0].click();
    assert.equal($(confirmInvalid), null);
    assert.equal(state.writes, 1);
  });
});
