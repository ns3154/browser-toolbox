// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import {
  createWorkspaceService,
  WORKSPACE_KEY,
  WorkspaceError,
} from "../../../pages/tab_list/workspace_data.js";
import { fixture, tab } from "./tab_workspace_fixture.js";

const active = () => false;
const opaque = { invalid: true };

function mixed() {
  const model = fixture();
  const { api, state } = model;
  const bad = (index) => ({
    id: crypto.randomUUID(),
    name: "不可回显的名称" + index,
    urls: [tab(30 + index).url, "https://private.test/?code=hidden-value-" + index],
  });
  const good = { id: crypto.randomUUID(), name: "正常资料", urls: [tab(1).url, tab(7).url] };
  const raw = [bad(1), good, bad(2)];
  state.local[WORKSPACE_KEY] = structuredClone(raw);

  // 在存储边界记录每次请求，包括被拒绝或没有实际落盘的请求。
  const requests = [];
  const local = api.storage.local;
  function recordWrites(store) {
    local.set = (patch) => {
      requests.push(structuredClone(patch));
      return store(patch);
    };
  }
  const remove = local.remove;
  local.remove = (key) => {
    requests.push({ remove: key });
    return remove(key);
  };
  const set = local.set;
  recordWrites(set);
  function checkWrites(expected = [], stored = raw) {
    assert.deepEqual(requests, expected.map((groups) => ({ [WORKSPACE_KEY]: groups })));
    assert.deepEqual(state.local, { [WORKSPACE_KEY]: stored });
  }
  return { ...model, good, raw, local, set, requests, recordWrites, checkWrites };
}

function safeError(error, key) {
  assert.ok(error instanceof WorkspaceError);
  if (key) assert.equal(error.message, key);
  else assert.match(error.message, /^(?:tabWorkspace(?:Changed|InvalidData|Busy)|tabManageChanged)$/);
  return true;
}

const rejected = (run, key) =>
  assert.rejects(Promise.resolve().then(run), (error) => safeError(error, key));

function checkView(groups, expected) {
  assert.deepEqual(groups, expected);
  for (const group of groups) {
    if (group.invalid) assert.deepEqual(Reflect.ownKeys(group), ["invalid"]);
  }
}

Deno.test("混合库只返回正常组和不透明占位，普通读写仍严格拒绝", async () => {
  const { service, raw, good, save, checkWrites } = mixed();
  const groups = await service.inspect();
  checkView(groups, [opaque, good, opaque]);
  assert.notEqual(groups[0], groups[2]);
  assert.equal(service.matches(groups, structuredClone(raw)), true);
  assert.equal(service.matches(groups, groups), false);
  for (
    const run of [
      service.list,
      save,
      () => service.rename(groups[1], "更名"),
      () => service.remove(groups[1]),
    ]
  ) await rejected(run, "tabWorkspaceInvalidData");
  checkWrites();
});

Deno.test("混合库只允许本服务检查过的正常实例预览和恢复，不能重放异常组的安全子集", async () => {
  const model = mixed();
  const { service, state, raw, good, checkWrites } = model;
  const groups = await service.inspect();
  const peer = createWorkspaceService(model);
  const foreign = await peer.inspect();
  for (const item of [groups[0], raw[0], structuredClone(groups[1]), foreign[1]]) {
    await rejected(() => service.preview(item));
    await rejected(() => service.restore(item, [item.urls?.[0] ?? raw[0].urls[0]]));
  }
  assert.deepEqual(state.created, []);
  assert.deepEqual(await service.preview(groups[1]), new Set([good.urls[0]]));
  const result = await service.restore(groups[1], good.urls);
  assert.deepEqual([...result], [[good.urls[0], "existing"], [good.urls[1], "opened"]]);
  assert.deepEqual(state.created, [{ windowId: 1, url: good.urls[1], active: false }]);
  checkWrites();
});

Deno.test("检查后正常组被替换，预览和恢复都须重新核对", async () => {
  for (const action of ["preview", "restore"]) {
    const { service, state, raw, checkWrites } = mixed();
    const groups = await service.inspect();
    const changed = structuredClone(raw);
    changed[1].name = "另一页改名";
    state.local[WORKSPACE_KEY] = structuredClone(changed);
    await rejected(() => service[action](groups[1], groups[1].urls));
    assert.deepEqual(state.created, []);
    checkWrites([], changed);
  }
});

Deno.test("删除异常组拒绝伪造、克隆、跨服务、正常组和缺失撤销回调的意图", async () => {
  const model = mixed();
  const { service, raw, checkWrites } = model;
  const [handle, good] = await service.inspect();
  const peer = createWorkspaceService(model);
  const [foreign] = await peer.inspect();
  for (const item of [opaque, structuredClone(handle), raw[0], foreign, good]) {
    await rejected(() => service.removeInvalid(item, active));
  }
  await rejected(() => service.removeInvalid(handle));
  const [fresh] = await service.inspect();
  await rejected(() => service.removeInvalid(fresh, () => true));
  await rejected(() => service.removeInvalid(fresh, active));
  checkWrites();
});

Deno.test("删除只移除指定项，回读产生可用的新句柄，原始数据重新出现也不能复用旧意图", async () => {
  const { service, state, raw, good, checkWrites } = mixed();
  const groups = await service.inspect();
  const remaining = raw.slice(0, 2);
  const next = await service.removeInvalid(groups[2], active);
  checkView(next, [opaque, good]);
  assert.equal(service.matches(next, remaining), true);
  checkWrites([remaining], remaining);
  const healthy = await service.removeInvalid(next[0], active);
  checkView(healthy, [good]);
  checkWrites([remaining, [good]], [good]);
  state.local[WORKSPACE_KEY] = structuredClone(raw);
  await rejected(() => service.removeInvalid(groups[2], active));
  checkWrites([remaining, [good]]);
});

Deno.test("删除前仅其他异常组的隐藏内容或正常组有变化也必须停止", async () => {
  for (const index of [2, 1]) {
    const { service, raw, state, checkWrites } = mixed();
    const groups = await service.inspect();
    const changed = structuredClone(raw);
    changed[index].urls[0] = tab(88).url;
    state.local[WORKSPACE_KEY] = structuredClone(changed);
    assert.equal(service.matches(groups, changed), false);
    await rejected(() => service.removeInvalid(groups[0], active));
    checkWrites([], changed);
  }
});

Deno.test("锁内读取返回旧副本时其他异常组已变化，写前复查阻止覆盖", async () => {
  const { service, state, raw, local, checkWrites } = mixed();
  const [handle] = await service.inspect();
  const changed = structuredClone(raw);
  changed[2].urls[1] += "-changed";
  const get = local.get;
  local.get = (keys) => {
    const previous = get(keys);
    state.local[WORKSPACE_KEY] = structuredClone(changed);
    local.get = get;
    return previous;
  };
  await rejected(() => service.removeInvalid(handle, active), "tabWorkspaceChanged");
  checkWrites([], changed);
});

Deno.test("异常删除遵守同一把工作区锁，忙时不排队", async () => {
  const { service, checkWrites } = mixed();
  const [handle] = await service.inspect();
  await navigator.locks.request(WORKSPACE_KEY, () =>
    rejected(() => service.removeInvalid(handle, active), "tabWorkspaceBusy"));
  checkWrites();
});

Deno.test("两个管理页同时删除不同异常组，只有一个意图可以写入", async () => {
  const model = mixed();
  const { service, raw, checkWrites } = model;
  const peer = createWorkspaceService(model);
  const [first] = await service.inspect();
  const last = (await peer.inspect())[2];
  const results = await Promise.allSettled([
    service.removeInvalid(first, active),
    peer.removeInvalid(last, active),
  ]);
  const winner = results.findIndex((result) => result.status === "fulfilled");
  assert.ok(winner >= 0);
  const other = results[1 - winner];
  assert.equal(other.status, "rejected");
  safeError(other.reason);
  const remaining = raw.filter((_, index) => index !== winner * 2);
  checkView(results[winner].value, remaining.map((group) => group === raw[1] ? group : opaque));
  checkWrites([remaining], remaining);
});

Deno.test("删除重读过程中管理页所在窗口失效，禁止写入", async () => {
  const { service, state, local, checkWrites } = mixed();
  const [handle] = await service.inspect();
  const get = local.get;
  local.get = (keys) => {
    const result = get(keys);
    state.windows = [];
    return result;
  };
  await rejected(() => service.removeInvalid(handle, active), "tabWorkspacePrivate");
  checkWrites();
});

Deno.test("最后一个异步接口返回时撤销删除，不能沿用先前的确认", async () => {
  // 先用独立样本定位写前最后一个回执，再在相同流程中撤销，不固定读取次数。
  let cancelAt = Infinity;
  for (const cancel of [false, true]) {
    const { service, api, local, raw, checkWrites } = mixed();
    const [handle] = await service.inspect();
    let replies = 0, stale = false;
    for (const [target, method] of [[local, "get"], [api.windows, "get"], [api.tabs, "getCurrent"]]) {
      const call = target[method];
      target[method] = async (...args) => {
        const value = await call(...args);
        if (++replies === cancelAt) stale = true;
        return value;
      };
    }
    const run = () => service.removeInvalid(handle, () => stale);
    if (cancel) {
      await rejected(run);
      assert.equal(stale, true);
      checkWrites();
    } else {
      const write = local.set;
      local.set = (patch) => {
        cancelAt = replies;
        return write(patch);
      };
      await run();
      checkWrites([raw.slice(1)], raw.slice(1));
      assert.ok(cancelAt > 0 && Number.isFinite(cancelAt));
    }
  }
});

Deno.test("删除失败、写入无效、回读失败及隐藏内容不符均不泄露异常数据或重试", async () => {
  for (const mode of ["拒写", "无效", "回读失败", "隐藏内容变化"]) {
    const { service, raw, local, state, recordWrites, set, checkWrites } = mixed();
    const [handle] = await service.inspect();
    const remaining = raw.slice(1);
    const stored = structuredClone(remaining);
    const fail = () => Promise.reject(new Error(JSON.stringify(raw)));
    if (mode === "隐藏内容变化") stored[1].name += "并发修改";
    recordWrites((patch) => {
      if (mode === "拒写") return fail();
      if (mode === "无效") return;
      set(patch);
      if (mode === "回读失败") local.get = fail;
      if (mode === "隐藏内容变化") state.local[WORKSPACE_KEY] = structuredClone(stored);
    });
    await rejected(
      () => service.removeInvalid(handle, active),
      mode === "拒写" ? "tabWorkspaceWriteFailed" : "tabWorkspaceUnverified",
    );
    checkWrites([remaining], mode === "拒写" || mode === "无效" ? raw : stored);
    assert.equal(state.writes, mode === "拒写" || mode === "无效" ? 0 : 1);
  }
});

Deno.test("删除最后一个异常组应移除本机键，未生效时不能确认成功", async () => {
  for (const effective of [true, false]) {
    const { service, raw, state, local, requests } = mixed();
    state.local[WORKSPACE_KEY] = structuredClone(raw.slice(0, 1));
    const [handle] = await service.inspect();
    if (!effective) {
      local.remove = (key) => {
        requests.push({ remove: key });
      };
    }
    const run = () => service.removeInvalid(handle, active);
    if (effective) assert.deepEqual(await run(), []);
    else await rejected(run, "tabWorkspaceUnverified");
    assert.deepEqual(requests, [{ remove: WORKSPACE_KEY }]);
    assert.equal(state.writes, effective ? 1 : 0);
    assert.deepEqual(state.local, effective ? {} : { [WORKSPACE_KEY]: raw.slice(0, 1) });
  }
});

Deno.test("普通写回结果可直接与存储变更通知匹配", async () => {
  const { service, save, state } = fixture();
  const saved = await save();
  assert.equal(service.matches(saved, state.local[WORKSPACE_KEY]), true);
  const renamed = await service.rename(saved[0], "改名后");
  assert.equal(service.matches(saved, state.local[WORKSPACE_KEY]), false);
  assert.equal(service.matches(renamed, state.local[WORKSPACE_KEY]), true);
  const empty = await service.remove(renamed[0]);
  assert.equal(service.matches(empty, state.local[WORKSPACE_KEY]), true);
  assert.equal(state.writes, 3);
});

Deno.test("隔离快照拒绝跨记录的共享引用，不能按相同字段静默覆盖对象关系", async () => {
  const { service, state, checkWrites } = mixed();
  const records = state.local[WORKSPACE_KEY];
  records[0].extra = records[2].extra = { nested: true };
  await rejected(service.inspect, "tabWorkspaceInvalidData");
  checkWrites([], records);
});

Deno.test("未校验的通知中空对象变成特殊对象、共享引用或访问器都须立即撤销", async () => {
  const { service, state, checkWrites } = mixed();
  const records = state.local[WORKSPACE_KEY];
  records[0].extra = {};
  records[2].extra = {};
  const groups = await service.inspect();
  assert(service.matches(groups, structuredClone(records)));
  let calls = 0;
  for (const nonJson of [new Map(), new Date(), Object.defineProperty({}, "hidden", {
    get() {
      calls++;
      return "不可运行";
    },
  })]) {
    const changed = structuredClone(records);
    changed[0].extra = nonJson;
    assert.equal(service.matches(groups, changed), false);
  }
  const shared = structuredClone(records);
  shared[0].extra = shared[2].extra;
  assert.equal(service.matches(groups, shared), false);
  assert.equal(calls, 0);
  checkWrites([], records);
});
