// SPDX-License-Identifier: GPL-3.0-or-later
// 全部标签、窗口和存储均为内存替身，不访问浏览器、网络或个人数据。
import assert from "node:assert/strict";
import {
  LIMITS,
  prepareWorkspace,
  WORKSPACE_KEY,
  WorkspaceError,
} from "../../../pages/tab_list/workspace_data.js";

import { fixture, tab } from "./tab_workspace_fixture.js";

const rejected = (promise, message) =>
  assert.rejects(promise, (e) => e instanceof WorkspaceError && e.message === message);

Deno.test("工作区只保留安全完整网址，严格去重并保留查询顺序、编码和锚点", () => {
  const urls = [
    "https://example.test/path?a=a+b&b=1#one",
    "https://example.test/path?a=a%20b&b=1#one",
    "https://example.test/path?b=1&a=a+b#one",
    "https://example.test/path?b=1&a=a+b#two",
    "http://example.test:8080/",
  ];
  const input = urls.map((url, i) => tab(10 - i, url));
  const result = prepareWorkspace([input[0], tab(2, urls[0]), ...input.slice(1)]);
  assert.deepEqual(result.items.map((entry) => entry.url), urls);
  assert.deepEqual(result.items.map((entry) => entry.id), [10, 9, 8, 7, 6]);
  assert.equal(result.duplicates, 1);
  assert.equal(result.skipped, 0);
  assert(!JSON.stringify(result).includes(input[0].title));
});

Deno.test("凭据、签名、跨条目回显、嵌套跳转、一次性链接、受限页和不可见标签都不进入预览", () => {
  const unsafe = [
    "chrome://settings/",
    "about:blank",
    "file:///example",
    "javascript:void(0)",
    "data:text/plain,example",
    "https:///empty.test/",
    "https://host.test/bad%2",
    "https://user:pass@example.test/",
    "https://host.test/?token=synthetic-hidden-value",
    "https://host.test/path/synthetic-hidden-value",
    "https://host.test/#access_token=synthetic",
    "https://host.test/auth/abc",
    "https://host.test/?X-Amz-Signature=synthetic",
    "https://host.test/callback?code=synthetic",
    "https://host.test/?redirect=https%3A%2F%2Fb.test%2F%3Ftoken%3Dsynthetic",
    "https://host.test/?%2574icket=synthetic",
    "https://host.test/?key=synthetic",
    "https://host.test/#/reset-password/one",
    "https://host.test/%E2%80%AE",
    "https://host.test/" + "a".repeat(LIMITS.urlBytes),
    "https://host.test/" + "长".repeat(2000),
  ].map((url, index) => tab(index, url));
  const unavailable = [
    { incognito: true },
    { incognito: undefined },
    { hidden: true },
    { status: "loading" },
    { pendingUrl: "https://other.test/" },
    { cookieStoreId: "firefox-container-2" },
    { windowId: -1 },
    { id: -1 },
    { title: "token=synthetic" },
  ].map((overrides, i) => tab(30 + i, undefined, overrides));
  const input = [...unsafe, ...unavailable];
  assert.deepEqual(prepareWorkspace(input), { items: [], skipped: input.length, duplicates: 0 });
});

Deno.test("工作区拒绝空清单或超限选择，不静默截取", () => {
  assert.throws(() => prepareWorkspace([]), /tabWorkspaceNoSelection/);
  const tabs = Array.from({ length: LIMITS.tabs }, (_, i) => tab(i));
  assert.equal(prepareWorkspace(tabs).items.length, LIMITS.tabs);
  assert.throws(() => prepareWorkspace([...tabs, tab(100)]), /tabWorkspaceTabLimit/);
});

Deno.test("无痕、隐私未知、窗口不匹配时不接触存储，不创建页面", async () => {
  for (
    const override of [
      { private: true },
      { private: undefined },
      { owner: tab(900, undefined, { incognito: true }) },
      { owner: tab(900, undefined, { hidden: true }) },
      { windows: [] },
      { windows: [{ id: 1, incognito: true, type: "normal" }] },
      { windows: [{ id: 1, incognito: false, type: "popup" }] },
    ]
  ) {
    const { state, service, save } = fixture();
    Object.assign(state, override);
    for (
      const run of [
        service.list,
        save,
        () => service.preview({}),
        () => service.restore({}, []),
        () => service.rename({}, "不应写入"),
        () => service.remove({}),
      ]
    ) await rejected(run(), "tabWorkspacePrivate");
    assert.equal(state.reads + state.writes + state.created.length, 0);
  }
});

Deno.test("保存只写独立本机键，回读验证后方可更名、删除，最后一组删除时移除键", async () => {
  const { state, service, save } = fixture([tab(2), tab(1), tab(4, tab(1).url)]);
  const [group] = await save(" 阅读 ");
  assert.equal(state.reads, 2);
  assert.match(group.id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(state.local, {
    [WORKSPACE_KEY]: [{ id: group.id, name: "阅读", urls: [tab(2).url, tab(1).url] }],
  });
  assert.equal(state.created.length, 0);
  assert.equal(state.live.size, 3);
  const [renamed] = await service.rename(group, "书架");
  assert.deepEqual(renamed, { ...group, name: "书架" });
  assert.equal(state.reads, 4);
  await rejected(service.remove(group), "tabWorkspaceChanged");
  await rejected(service.rename(group, "过期"), "tabWorkspaceChanged");
  await rejected(service.restore(group, group.urls), "tabWorkspaceChanged");
  assert.deepEqual(await service.remove(renamed), []);
  assert.deepEqual(state.local, {});
  assert.equal(state.writes, 3);
  assert.equal(state.created.length, 0);
});

Deno.test("写入前复查来源同一性和可用性，预览失效、关闭、跳转或环境变更后不保存", async () => {
  for (
    const change of [
      { url: "https://changed.test/" },
      { hidden: true },
      { windowId: 2 },
      { pendingUrl: "https://changed.test/" },
      { id: 8 },
      { incognito: true },
      { title: "token=sample" },
      { cookieStoreId: "firefox-container-3" },
      null,
    ]
  ) {
    const { state, save } = fixture();
    if (change) state.live.set(1, { ...tab(1), ...change });
    else state.live.delete(1);
    await rejected(save(), "tabManageChanged");
    assert.equal(state.writes, 0);
  }
  const { api, state, service, save } = fixture();
  await rejected(
    service.save(prepareWorkspace(state.sources).items, "未写", () => true),
    "tabManageChanged",
  );
  api.windows.getAll = () => {
    state.private = true;
    return state.windows;
  };
  await rejected(save(), "tabWorkspacePrivate");
  assert.equal(state.writes, 0);
});

Deno.test("空名称、相同名称、敏感名称及超限均不能覆盖已保存的内容", async () => {
  const { state, service, save } = fixture();
  const [group] = await save();
  for (
    const name of [
      " ",
      "a".repeat(LIMITS.name + 1),
      "token=synthetic",
      "https://unsafe.test/",
      "a\u202eb",
    ]
  ) {
    await rejected(service.rename(group, name), "tabWorkspaceInvalidName");
  }
  await rejected(save(" 阅读清单 "), "tabWorkspaceNameTaken");
  for (let i = 1; i < LIMITS.groups; i++) await save("工作区 " + i);
  await rejected(save("超限"), "tabWorkspaceGroupLimit");
  assert.equal(state.writes, LIMITS.groups);
  assert.deepEqual((await service.list()).at(-1), group);
});

Deno.test("总字节预算拒绝整次写入，不淘汰旧工作区", async () => {
  const tabs = Array.from(
    { length: LIMITS.tabs },
    (_, i) => tab(i, "https://a.test/" + i + "/" + "x".repeat(3700)),
  );
  const { save, state } = fixture(tabs);
  await save("一");
  await save("二");
  const before = structuredClone(state.local);
  await rejected(save("三"), "tabWorkspaceSizeLimit");
  assert.deepEqual(state.local, before);
});

Deno.test("篡改的本地记录不显示、不重放、不自动重写", async () => {
  const { state, service, save } = fixture();
  const [group] = await save();
  for (
    const broken of [
      null,
      {},
      [null],
      [{ ...group, extra: "拒绝未知字段" }],
      [group, group],
      [{ ...group, name: "token=fake" }],
      [{ ...group, urls: [] }],
      [{ ...group, urls: ["chrome://settings/"] }],
      [{ ...group, urls: ["https://host.test/?secret=test"] }],
      [{ ...group, urls: [...group.urls, group.urls[0]] }],
    ]
  ) {
    state.local[WORKSPACE_KEY] = broken;
    await rejected(service.list(), "tabWorkspaceInvalidData");
    await rejected(service.restore(group, group.urls), "tabWorkspaceInvalidData");
  }
  assert.equal(state.writes, 1);
  assert.equal(state.created.length, 0);
});

Deno.test("写入失败和回读不一致分开报告，不回显接口错误，不自动重试", async () => {
  const { api, state, save, service } = fixture();
  const [group] = await save();
  api.storage.local.set = () => Promise.reject(new Error("含隐私信息的模拟报错"));
  await rejected(save("失败"), "tabWorkspaceWriteFailed");
  api.storage.local.set = async () => {};
  api.storage.local.remove = async () => {};
  await rejected(service.rename(group, "新名"), "tabWorkspaceUnverified");
  await rejected(service.remove(group), "tabWorkspaceUnverified");
  assert.deepEqual(state.local[WORKSPACE_KEY], [group]);
});

Deno.test("多管理页争用同一把锁时拒绝并发写入，不延迟重放", async () => {
  const { state, save } = fixture();
  await navigator.locks.request(WORKSPACE_KEY, () => rejected(save(), "tabWorkspaceBusy"));
  assert.equal(state.writes, 0);
});

Deno.test("恢复按原顺序只开勾选地址，执行时复查已打开和正在导航的普通标签", async () => {
  const { state, service, save } = fixture([tab(5), tab(4), tab(3), tab(2), tab(1)]);
  const [group] = await save();
  state.live.clear();
  state.live.set(5, tab(5, undefined, { incognito: true }));
  state.live.set(4, tab(4, undefined, { hidden: true }));
  state.live.set(3, tab(3, undefined, { cookieStoreId: "firefox-container-1" }));
  state.live.set(2, tab(2, undefined, { windowId: 2 }));
  assert.deepEqual(await service.preview(group), new Set([tab(2).url]));
  state.live.set(8, tab(8, undefined, { pendingUrl: tab(1).url }));
  await rejected(service.restore(group, ["https://unlisted.test/"]), "tabWorkspaceChanged");
  const result = await service.restore(group, [
    tab(1).url,
    tab(2).url,
    tab(3).url,
    tab(5).url,
    tab(3).url,
  ]);
  assert.deepEqual(
    state.created,
    [5, 3].map((id) => ({ active: false, windowId: 1, url: tab(id).url })),
  );
  assert.deepEqual([...result.values()], ["opened", "opened", "existing", "existing"]);
  assert.equal(state.writes, 1);
});

Deno.test("逐项回读新标签 ID，区分请求失败、待提交、错窗、找不到来源和确认打开", async () => {
  const { api, state, service, save } = fixture([1, 2, 3, 4, 5, 6, 7].map((i) => tab(i)));
  const [group] = await save();
  state.live.clear();
  const create = api.tabs.create;
  api.tabs.create = async (details) => {
    if (details.url === tab(1).url) throw new Error("拒绝");
    const result = await create(details);
    if (details.url === tab(2).url) result.pendingUrl = result.url;
    if (details.url === tab(3).url) result.windowId = 20;
    if (details.url === tab(4).url) state.live.delete(result.id);
    if (details.url === tab(5).url) result.url = "https://redirect.test/";
    if (details.url === tab(6).url) result.incognito = true;
    return { id: result.id, url: details.url };
  };
  const result = await service.restore(group, group.urls);
  assert.deepEqual([...result.values()], [
    "failed",
    "opening",
    "unconfirmed",
    "unconfirmed",
    "unconfirmed",
    "unconfirmed",
    "opened",
  ]);
});

Deno.test("用户停止后不再打开后续标签，不回滚已经打开的页面", async () => {
  const { state, save, service } = fixture();
  const [group] = await save();
  state.live.clear();
  let stopped = false;
  const results = await service.restore(group, group.urls, {
    progress: () => {
      stopped = true;
    },
    stopped: () => stopped,
  });
  assert.deepEqual([...results.values()], ["opened", "stopped"]);
  assert.equal(state.created.length, 1);
  assert.equal(state.live.size, 1);
});

Deno.test("恢复期间其他页面恰好打开后续网址时再查重，结束后撤销监听", async () => {
  const { state, service, save } = fixture();
  const [group] = await save();
  state.live.clear();
  const result = await service.restore(group, group.urls, {
    progress: (count) => {
      if (count !== 1) return;
      const current = tab(7, tab(2).url);
      state.live.set(current.id, current);
      for (const listener of state.listeners) listener(current.id, { url: current.url }, current);
    },
  });
  assert.deepEqual([...result.values()], ["opened", "existing"]);
  assert.equal(state.created.length, 1);
  assert.equal(state.listeners.size, 0);
});

Deno.test("执行中移动管理页时停止，不能把后续标签开到新窗口", async () => {
  const { state, service, save } = fixture();
  const [group] = await save();
  state.live.clear();
  state.windows.push({ id: 2, type: "normal", incognito: false });
  await rejected(
    service.restore(group, group.urls, {
      progress: () => {
        state.owner.windowId = 2;
      },
    }),
    "tabWorkspacePrivate",
  );
  assert.equal(state.created.length, 1);
  assert.equal(state.listeners.size, 0);
});

function mixedWorkspace() {
  const model = fixture();
  const group = (name, url) => ({ id: crypto.randomUUID(), name, urls: [url] });
  model.state.local[WORKSPACE_KEY] = [
    group("不可展示甲", "chrome://settings/"),
    group("正常", tab(7).url),
    group("不可展示乙", "about:blank"),
  ];
  return model;
}

Deno.test("混合清单只暴露匿名占位，仅原正常项可预览恢复，普通读写仍整库拒绝", async () => {
  const { state, service, save } = mixedWorkspace();
  const raw = state.local[WORKSPACE_KEY];
  const groups = await service.inspect();
  assert.deepEqual(groups, [{ invalid: true }, raw[1], { invalid: true }]);
  assert.deepEqual(Reflect.ownKeys(groups[0]), ["invalid"]);
  assert.notEqual(groups[0], groups[2]);
  assert(service.matches(groups, structuredClone(raw)));
  const good = groups[1];
  for (
    const run of [
      service.list,
      save,
      () => service.rename(good, "改名"),
      () => service.remove(good),
      () => service.preview(groups[0]),
      () => service.restore(groups[2], raw[2].urls),
      () => service.preview(structuredClone(good)),
      () => service.restore(structuredClone(good), good.urls),
    ]
  ) await rejected(run(), "tabWorkspaceInvalidData");
  assert.equal(state.writes, 0);
  assert.equal(state.created.length, 0);
  assert.deepEqual(await service.preview(good), new Set());
  assert.deepEqual([...(await service.restore(good, good.urls)).values()], ["opened"]);
  assert.deepEqual(state.created.map((item) => item.url), good.urls);
  raw[2].name = "另一异常组已变更";
  assert(!service.matches(groups, raw));
  await rejected(service.preview(good), "tabWorkspaceChanged");
  await rejected(service.restore(good, good.urls), "tabWorkspaceChanged");
  assert.equal(state.created.length, 1);
});

Deno.test("多异常组每次只删确认项，按原顺序保留其他原始数据，清理后恢复普通写入", async () => {
  const { state, service } = mixedWorkspace();
  const before = structuredClone(state.local[WORKSPACE_KEY]);
  const groups = await service.inspect();
  const current = await service.removeInvalid(groups[2], () => false);
  assert.deepEqual(state.local[WORKSPACE_KEY], before.slice(0, 2));
  assert.deepEqual(current, [{ invalid: true }, before[1]]);
  assert(service.matches(current, state.local[WORKSPACE_KEY]));
  await rejected(service.removeInvalid(groups[2], () => false), "tabWorkspaceChanged");
  await rejected(service.removeInvalid(groups[0], () => false), "tabWorkspaceChanged");
  assert.equal(state.writes, 1);
  const remaining = await service.removeInvalid(current[0], () => false);
  assert.deepEqual(remaining, [before[1]]);
  const renamed = await service.rename(remaining[0], "恢复普通写入");
  assert(service.matches(renamed, state.local[WORKSPACE_KEY]));
  assert.equal(state.writes, 3);
});

Deno.test("删除通知早于写入回执时仅匹配本次准确结果，仍须独立回读", async () => {
  for (const corrupt of [false, true]) {
    const { state, service, api } = mixedWorkspace();
    const groups = await service.inspect();
    const expected = structuredClone(state.local[WORKSPACE_KEY].slice(1));
    const set = api.storage.local.set;
    let cancelled = false;
    api.storage.local.set = (patch) => {
      const changed = structuredClone(expected);
      changed[1].name = "隐藏字段已变化";
      assert(!service.matches(groups, changed));
      cancelled = !service.matches(groups, expected);
      if (corrupt) patch[WORKSPACE_KEY][1].name = changed[1].name;
      set(patch);
    };
    const result = service.removeInvalid(groups[0], () => cancelled);
    if (corrupt) await rejected(result, "tabWorkspaceUnverified");
    else assert.deepEqual(await result, [expected[0], { invalid: true }]);
    assert(!service.matches(groups, expected));
    assert.equal(state.writes, 1);
  }
});

Deno.test("删除异常项在锁内重读时撤销、其他记录并发变化或争锁失败都不重放", async () => {
  for (const mode of ["撤销", "并发", "争锁"]) {
    const { state, api, service } = mixedWorkspace();
    const [handle] = await service.inspect();
    let cancelled = false;
    const read = api.storage.local.get;
    api.storage.local.get = (keys) => {
      const copy = read(keys);
      if (mode === "撤销") cancelled = true;
      if (mode === "并发") state.local[WORKSPACE_KEY][1].name = "已在另一页修改";
      return copy;
    };
    const remove = () => service.removeInvalid(handle, () => cancelled);
    if (mode === "争锁") {
      await navigator.locks.request(WORKSPACE_KEY, () => rejected(remove(), "tabWorkspaceBusy"));
    } else {
      await rejected(remove(), "tabWorkspaceChanged");
    }
    cancelled = false;
    await rejected(remove(), "tabWorkspaceChanged");
    assert.equal(state.writes, 0);
  }
});

Deno.test("最后一条异常组必须移除键，写失败与回读不符均不重试", async () => {
  for (const mode of ["成功", "写失败", "残留空数组"]) {
    const { state, api, service } = mixedWorkspace();
    state.local[WORKSPACE_KEY].length = 1;
    const [handle] = await service.inspect();
    const remove = api.storage.local.remove;
    let calls = 0;
    api.storage.local.remove = (key) => {
      calls++;
      if (mode === "写失败") throw new Error("不可展示");
      remove(key);
      if (mode === "残留空数组") state.local[key] = [];
    };
    const result = service.removeInvalid(handle, () => false);
    if (mode === "成功") {
      assert.deepEqual(await result, []);
      assert(!Object.hasOwn(state.local, WORKSPACE_KEY));
    } else {
      await rejected(result, mode === "写失败" ? "tabWorkspaceWriteFailed" : "tabWorkspaceUnverified");
    }
    await rejected(service.removeInvalid(handle, () => false), "tabWorkspaceChanged");
    assert.equal(calls, 1);
  }
});
