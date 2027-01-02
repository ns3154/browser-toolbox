// SPDX-License-Identifier: GPL-3.0-or-later
// 模拟浏览器接口已返回新状态，而管理页的移窗、导航或可见性通知尚未送达。
import assert from "node:assert/strict";
import { prepareWorkspace } from "../../../pages/tab_list/workspace_data.js";
import { fixture, tab } from "./tab_workspace_fixture.js";

const normal = (id) => ({ id, type: "normal", incognito: false });
const privateWindow = /tabWorkspacePrivate/;
function assertReleased(api) {
  for (const [key, event] of Object.entries(api.tabs)) {
    if (key.startsWith("on")) assert.equal(event.size, 0, key);
  }
}
async function saved(sources) {
  const model = fixture(sources);
  const [group] = await model.save();
  model.state.live.clear();
  model.state.windows.push(normal(2));
  return { ...model, group };
}

Deno.test("暂存时来源仍在普通窗口，管理页窗口缺失或移走也不能写入", async () => {
  for (const moved of [false, true]) {
    const { state, api, save } = fixture([tab(1, undefined, { windowId: 2 })]);
    state.windows.push(normal(2));
    api.windows.getAll = () => {
      if (moved) state.owner = { ...state.owner, windowId: 2 };
      return moved ? state.windows : [normal(2)];
    };
    await assert.rejects(save(), privateWindow);
    assert.equal(state.writes, 0);
  }
});

Deno.test("读存量期间管理页移窗、替换、隐藏、导航或变更容器均不能沿用旧环境", async () => {
  for (const action of ["list", "rename", "remove", "restore", "preview"]) {
    for (
      const change of [
        { windowId: 2 },
        { id: 123 },
        { hidden: true },
        { incognito: true },
        { cookieStoreId: "firefox-default" },
        { pendingUrl: tab(7).url },
        { url: tab(7).url },
      ]
    ) {
      const { state, api, service, group } = await saved();
      const read = api.storage.local.get;
      api.storage.local.get = (keys) => {
        state.owner = { ...state.owner, ...change };
        return read(keys);
      };
      await assert.rejects(
        service[action](group, action === "rename" ? "改名" : group.urls),
        privateWindow,
      );
      assert.equal(state.writes, 1);
      assert.equal(state.created.length, 0);
      assertReleased(api);
    }
  }
});

Deno.test("写入发出后管理页失效时不再回读，回读中移窗也只报未确认", async () => {
  for (const when of ["已写入", "回读中"]) {
    for (const action of ["rename", "remove"]) {
      const { state, api, service, group } = await saved();
      const reads = state.reads;
      const method = action === "remove" ? "remove" : "set";
      const write = api.storage.local[method], read = api.storage.local.get;
      api.storage.local[method] = (arg) => {
        write(arg);
        if (when === "已写入") state.windows = [];
        else {api.storage.local.get = (keys) => {
            state.owner.windowId = 2;
            return read(keys);
          };}
      };
      await assert.rejects(service[action](group, "改名"), /tabWorkspaceUnverified/);
      assert.equal(state.writes, 2);
      assert.equal(state.reads - reads, when === "已写入" ? 1 : 2);
    }
  }
});

Deno.test("最后一次核实管理页期间草稿被撤销，不能保存旧的来源快照", async () => {
  const { state, api, service } = fixture();
  let stale = false;
  const getAll = api.windows.getAll;
  api.windows.getAll = () => {
    api.tabs.getCurrent = () => {
      stale = true;
      return state.owner;
    };
    return getAll();
  };
  await assert.rejects(
    service.save(prepareWorkspace(state.sources).items, "资料", () => stale),
    /tabManageChanged/,
  );
  assert.equal(state.writes, 0);
});

Deno.test("查重和二次查重期间移窗，不显示旧预览，也不往旧窗口打开任何页面", async () => {
  for (const action of ["preview", "restore"]) {
    for (const moveAt of [1, 2]) {
      const { state, api, group, service } = await saved();
      let queries = 0;
      api.tabs.query = () => {
        if (++queries === moveAt) state.owner.windowId = 2;
        else api.tabs.onUpdated.emit(8, { url: group.urls[0] }, tab(8, group.urls[0]));
        return [];
      };
      await assert.rejects(service[action](group, group.urls), privateWindow);
      assert.equal(queries, moveAt);
      assert.equal(state.created.length, 0);
      assertReleased(api);
    }
  }
});

Deno.test("最后一页创建和回读期间移窗，不得确认已在本窗口打开或重发请求", async () => {
  for (const step of ["create", "get"]) {
    const { state, api, service, group } = await saved([tab(1)]);
    const invoke = api.tabs[step];
    api.tabs[step] = (arg) => {
      const reply = invoke(arg);
      state.owner.windowId = 2;
      return reply;
    };
    let completed = 0;
    await assert.rejects(
      service.restore(group, group.urls, { progress: () => completed++ }),
      privateWindow,
    );
    assert.equal(state.created.length, 1);
    assert.equal(completed, 0);
    assertReleased(api);
  }
});

Deno.test("恢复中同址页重新可见、挂接、替换或出现待提交导航，均跳过该页", async () => {
  for (const event of ["onUpdated", "onAttached", "onReplaced", "onCreated", "pendingUrl"]) {
    const { api, state, group, service } = await saved();
    const other = tab(12, group.urls[1], { windowId: 2, hidden: true });
    if (event === "onUpdated") state.live.set(12, other);
    const results = await service.restore(group, group.urls, {
      progress(count) {
        if (count !== 1) return;
        other.hidden = false;
        if (event === "pendingUrl") {
          other.pendingUrl = other.url;
          other.url = tab(9).url;
        }
        state.live.set(12, other);
        if (event === "onCreated") api.tabs.onCreated.emit(other);
        if (event === "onReplaced") api.tabs.onReplaced.emit(12, 11);
        if (event === "onAttached") api.tabs.onAttached.emit(12, { newWindowId: 2 });
        if (event === "onUpdated") api.tabs.onUpdated.emit(12, { hidden: false }, other);
        if (event === "pendingUrl") api.tabs.onUpdated.emit(12, { title: "加载中" }, other);
      },
    });
    assert.deepEqual([...results.values()], ["opened", "existing"]);
    assert.equal(state.created.length, 1);
    assertReleased(api);
  }
});

Deno.test("恢复中同址页关闭、移出、跳转或变为不可用时重新核对原命中", async () => {
  for (
    const event of [
      "onRemoved",
      "onDetached",
      "onReplaced",
      "url",
      "hidden",
      "incognito",
      "cookieStoreId",
    ]
  ) {
    const { api, state, group, service } = await saved();
    const other = tab(12, group.urls[1]);
    state.live.set(12, other);
    const results = await service.restore(group, group.urls, {
      progress(count) {
        if (count !== 1) return;
        if (event.startsWith("on")) {
          state.live.delete(12);
          if (event === "onReplaced") api.tabs.onReplaced.emit(13, 12);
          else api.tabs[event].emit(12);
        } else {
          other[event] = {
            url: tab(9).url,
            hidden: true,
            incognito: true,
            cookieStoreId: "firefox-container-2",
          }[event];
          api.tabs.onUpdated.emit(12, { [event]: other[event] }, other);
        }
      },
    });
    assert.deepEqual([...results.values()], ["opened", "opened"]);
    assert.deepEqual(state.created.map((item) => item.url), group.urls);
    assertReleased(api);
  }
});

Deno.test("变化发生在二次查询回执或管理页核验期间时，不能消费过期快照", async () => {
  for (const step of ["query", "getCurrent"]) {
    const { api, state, group, service } = await saved();
    const peer = tab(23, group.urls[0]);
    let queries = 0;
    const notify = () => api.tabs.onCreated.emit(peer);
    api.tabs.query = () => {
      queries++;
      if (queries === 1) notify();
      if (queries === 2) {
        if (step === "query") notify();
        else {api.tabs.getCurrent = () => {
            if (queries === 2) notify();
            return state.owner;
          };}
      }
      return queries >= 3 ? [peer] : [];
    };
    const results = await service.restore(group, group.urls);
    assert.deepEqual([...results.values()], ["existing", "opened"]);
    assert.equal(queries, 3);
    assert.equal(state.created.length, 1);
    assertReleased(api);
  }
});

Deno.test("持续变动时查重次数有界，用户停止后不再执行，无变化时复用一次查询", async () => {
  for (const mode of ["持续变化", "停止", "稳定"]) {
    const { api, state, group, service } = await saved();
    let queries = 0;
    api.tabs.query = () => {
      queries++;
      if (mode === "持续变化") api.tabs.onAttached.emit(88, { newWindowId: 1 });
      return [];
    };
    const restoring = service.restore(group, group.urls, {
      stopped: () => mode === "停止" && queries > 0,
    });
    if (mode === "持续变化") {
      await assert.rejects(restoring, /tabManageChanged/);
      assert.equal(queries, 3);
    } else {
      const result = await restoring;
      assert.equal(queries, 1);
      assert.deepEqual([...result.values()], Array(2).fill(mode === "停止" ? "stopped" : "opened"));
    }
    assert.equal(state.created.length, mode === "稳定" ? 2 : 0);
    assertReleased(api);
  }
});

Deno.test("创建回执已表明错窗或不可用时，不再读取该标签或改用同址替身", async () => {
  for (
    const change of [
      { windowId: 2 },
      { incognito: true },
      { hidden: true },
      { cookieStoreId: "firefox-container-1" },
      { id: 900 },
      { id: -1 },
    ]
  ) {
    const { state, api, service, group } = await saved([tab(1)]);
    let reads = 0;
    const create = api.tabs.create;
    api.tabs.create = (details) => ({ ...create(details), ...change });
    api.tabs.get = () => {
      reads++;
      return tab(100, group.urls[0]);
    };
    const result = await service.restore(group, group.urls);
    assert.equal(result.get(group.urls[0]), "unconfirmed");
    assert.equal(state.created.length, 1);
    assert.equal(reads, 0);
    assertReleased(api);
  }
});

Deno.test("新标签回读时碰到移窗或替换通知，不采信迟到的旧回执", async () => {
  for (const event of ["onDetached", "onAttached", "onReplaced", "onRemoved", "onUpdated"]) {
    const { state, api, service, group } = await saved([tab(1)]);
    const get = api.tabs.get;
    api.tabs.get = (id) => {
      const old = get(id);
      if (event === "onReplaced") api.tabs.onReplaced.emit(321, id);
      else if (event === "onUpdated") {
        api.tabs.onUpdated.emit(id, { windowId: 2 }, { ...state.live.get(id), windowId: 2 });
      } else api.tabs[event].emit(id);
      return old;
    };
    const result = await service.restore(group, group.urls);
    assert.equal(result.get(group.urls[0]), "unconfirmed");
    assert.equal(state.created.length, 1);
    assertReleased(api);
  }
});

Deno.test("窗口接口失败或管理页正在导航时不读本地记录，异常中断也清理查重监听", async () => {
  for (const change of ["window", "current", "loading"]) {
    const { api, state, service } = fixture();
    const failed = () => Promise.reject(new Error("仅用于模拟接口失败"));
    if (change === "window") api.windows.get = failed;
    if (change === "current") api.tabs.getCurrent = failed;
    if (change === "loading") state.owner.status = "loading";
    await assert.rejects(service.list(), privateWindow);
    assert.equal(state.reads, 0);
  }
  for (const action of ["query", "subscribe"]) {
    const { api, state, service, group } = await saved();
    const failed = () => {
      throw new Error("模拟失败");
    };
    if (action === "query") api.tabs.query = failed;
    else api.tabs.onAttached.addListener = failed;
    await assert.rejects(service.restore(group, group.urls), /模拟失败/);
    assert.equal(state.created.length, 0);
    assertReleased(api);
  }
});

Deno.test("已打开目标仅更新标题时复用查重结果，不因无关通知反复拉取所有窗口", async () => {
  const { api, state, service, group } = await saved();
  const peer = tab(10, group.urls[1]);
  state.live.set(10, peer);
  let queries = 0;
  const query = api.tabs.query;
  api.tabs.query = (options) => {
    queries++;
    return query(options);
  };
  const result = await service.restore(group, group.urls, {
    progress(count) {
      if (count === 1) api.tabs.onUpdated.emit(peer.id, { title: "新标题" }, peer);
    },
  });
  assert.equal(queries, 1);
  assert.deepEqual([...result.values()], ["opened", "existing"]);
  assertReleased(api);
});
