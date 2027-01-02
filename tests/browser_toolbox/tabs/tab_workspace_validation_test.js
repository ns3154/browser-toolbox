// SPDX-License-Identifier: GPL-3.0-or-later
// 只使用合成网址；检查草稿、持久化内容和回读，不触碰浏览器或用户资料。
import assert from "node:assert/strict";
import { LIMITS, prepareWorkspace, WORKSPACE_KEY } from "../../../pages/tab_list/workspace_data.js";
import {
  inspectGroups,
  parseGroups,
  prepareWorkspaceReview,
  WorkspaceError,
} from "../../../pages/tab_list/workspace_validation.js";
import { fixture, tab } from "./tab_workspace_fixture.js";

const marker = "synthetic-shared-text";

function storedGroup(name, changes = {}) {
  return { id: crypto.randomUUID(), name, urls: [tab(1).url], ...changes };
}

function rejectsSnapshot(raw) {
  for (const read of [inspectGroups, parseGroups]) {
    assert.throws(() => read(raw), (error) =>
      error instanceof WorkspaceError && error.message === "tabWorkspaceInvalidData" &&
      !String(error.stack).includes(marker)
    );
  }
}

Deno.test("可定位的异常组原位隔离，严格读取仍拒绝，检查结果不携带异常内容", () => {
  const first = storedGroup("资料"), last = storedGroup("阅读");
  const bad = [
    { id: crypto.randomUUID() },
    storedGroup(marker, { title: marker }),
    storedGroup("ticket=" + marker),
    storedGroup("重复网址", { urls: [tab(1).url, tab(1).url] }),
    storedGroup("空", { urls: [] }),
    storedGroup("格式", { urls: [null] }),
    storedGroup("地址", { urls: "https://example.test/" + marker }),
    storedGroup("敏感", { urls: [tab(1).url, "https://a.test/?ticket=" + marker] }),
    storedGroup("解析", { urls: ["http://[?ticket=" + marker] }),
  ];
  const raw = [first, ...bad, last];
  const before = structuredClone(raw);
  const result = inspectGroups(raw);
  assert.deepEqual(result, [first, ...bad.map(() => null), last]);
  assert(!JSON.stringify(result).includes(marker));
  assert.throws(() => parseGroups(raw), { message: "tabWorkspaceInvalidData" });
  result[0].urls.pop();
  assert.deepEqual(raw, before);
  assert.deepEqual(inspectGroups([]), []);
});

Deno.test("重名全部隔离，不因先后顺序或其中一组已损坏而放行", () => {
  const good = storedGroup("单独");
  const raw = [storedGroup(marker), good, storedGroup(marker), storedGroup(marker, { urls: [] })];
  assert.deepEqual(inspectGroups(raw), [null, good, null, null]);
  assert.deepEqual(inspectGroups(raw.slice(1)), [good, null, null]);
  assert.deepEqual(inspectGroups(raw.slice(0, 2)), raw.slice(0, 2));
});

Deno.test("整体结构、唯一身份及所有上限优先于单组隔离", () => {
  const good = storedGroup("正常"), bad = storedGroup("异常", { urls: [] });
  for (
    const raw of [
      null,
      { groups: [good] },
      [bad, null],
      [bad, { name: marker }],
      [bad, { id: marker }],
      [bad, { ...good, id: bad.id }],
      [bad, storedGroup("名".repeat(LIMITS.name + 1))],
      [bad, storedGroup("网址", { urls: ["文".repeat(1366)] })],
      [bad, storedGroup("数量", { urls: Array(LIMITS.tabs + 1).fill(null) })],
      Array.from({ length: LIMITS.groups + 1 }, (_, i) => storedGroup(String(i))),
    ]
  ) rejectsSnapshot(raw);
  const mixed = [good, { ...bad, extra: "" }];
  const size = new TextEncoder().encode(JSON.stringify(mixed)).length;
  mixed[1].extra = "x".repeat(LIMITS.totalBytes - size);
  assert.deepEqual(inspectGroups(mixed), [good, null]);
  mixed[1].extra += "x";
  rejectsSnapshot(mixed);
});

Deno.test("拒绝删除后无法无损回写的快照，不执行访问器或序列化钩子", () => {
  const good = storedGroup("正常");
  let calls = 0;
  function unexpected() {
    calls++;
    throw new Error(marker);
  }
  const cyclic = {};
  cyclic.self = cyclic;
  rejectsSnapshot(Object.assign(new Array(1), { extra: good }));
  for (
    const extra of [
      undefined,
      NaN,
      Infinity,
      -0,
      1n,
      Symbol(marker),
      cyclic,
      new Date(),
      new Map(),
      new Array(1),
      Object.assign([marker], { extra: marker }),
      { [Symbol(marker)]: marker },
      { toJSON: unexpected },
      Object.defineProperty({}, "hidden", { value: marker }),
      Object.defineProperty({}, "value", { enumerable: true, get: unexpected }),
    ]
  ) rejectsSnapshot([good, storedGroup("损坏", { extra })]);
  assert.equal(calls, 0);
});

Deno.test("非默认容器只占跳过总数的一部分，不改变普通页、重复页和私密页的处理", () => {
  const container = { cookieStoreId: "firefox-container-7", title: marker };
  const sources = [
    tab(1),
    tab(2, undefined, { cookieStoreId: "firefox-default" }),
    tab(3, tab(1).url),
    tab(4, "https://example.test/" + marker, container),
    tab(5, undefined, { ...container, hidden: true }),
    tab(6, undefined, { ...container, incognito: true }),
    tab(7, undefined, { cookieStoreId: "" }),
  ];
  const review = prepareWorkspaceReview(sources);
  assert.deepEqual(review, { ...prepareWorkspace(sources), containers: 1 });
  assert.deepEqual(review.items.map(({ id }) => id), [1, 2]);
  assert.equal(review.skipped, 4);
  assert.equal(review.duplicates, 1);
  assert(!JSON.stringify(review).includes(marker));
});

Deno.test("已排除的会话、超长和一次性来源不能经同批网址、标题或自填名称落盘", async () => {
  for (
    const suffix of [
      "?token=" + marker,
      "?token=" + marker + "&q=" + "x".repeat(LIMITS.urlBytes),
      "?q=" + "文".repeat(1400) + "&token=" + marker,
      "?ticket=" + marker,
      "?ticket=%252573ynthetic-shared-text",
      "?x=1#%2574icket=" + marker,
      "?other=1;otp=" + marker,
      "?redirect=" + encodeURIComponent("https://example.test/?auth_code=" + marker),
      "#/reset-password/" + marker,
      "magic-link/" + marker,
      "verify-email/" + marker,
    ]
  ) {
    const sources = [
      tab(1, "https://a.test/" + suffix),
      tab(2, "https://b.test/path/" + marker),
      tab(3, "https://b.test/path/%2573ynthetic-shared-text"),
      tab(4, undefined, { title: "资料 " + marker }),
      tab(5),
      tab(6),
      tab(7, tab(6).url),
    ];
    for (const input of [sources, sources.toReversed()]) {
      const { state, service } = fixture(input);
      const draft = prepareWorkspace(input);
      assert.equal(draft.skipped, 4);
      assert.equal(draft.duplicates, 1);
      assert(!JSON.stringify(draft).includes(marker));
      const items = draft.items.filter(({ url }) => url === tab(6).url);
      assert.equal(items.length, 1);
      await assert.rejects(service.save(items, "资料 " + marker), /tabWorkspaceInvalidName/);
      assert.equal(state.writes, 0);
      const [group] = await service.save(items, "可保存的资料");
      assert.deepEqual(group.urls, [tab(6).url]);
      assert.deepEqual(state.local[WORKSPACE_KEY], [group]);
      assert(!JSON.stringify(state.local).includes(marker));
    }
  }
});

Deno.test("标题里的明确敏感赋值也参与跨项检查，普通业务参数不误伤其他地址", async () => {
  for (
    const title of [
      "ticket=" + marker,
      "资料 access_token=" + marker,
      "资料 %2574icket%253D" + marker,
      "旧网址 https://a.test/?otp=" + marker,
    ]
  ) {
    const sources = [tab(1, undefined, { title }), tab(2, "https://b.test/" + marker), tab(3)];
    const { state, save } = fixture(sources);
    await assert.rejects(save(marker), /tabWorkspaceInvalidName/);
    const [group] = await save();
    assert.deepEqual(group.urls, [tab(3).url]);
    assert(!JSON.stringify(state.local).includes(marker));
  }
  const ordinary = [
    tab(1, undefined, { title: "项目 goodsId=" + marker }),
    tab(2, "https://b.test/" + marker),
  ];
  assert.equal(prepareWorkspace(ordinary).items.length, 2);
});

Deno.test("隔离不可用来源，无法完成整批核查时不放行同批地址", () => {
  const regular = tab(1, "https://example.test/read/" + marker);
  const withSlash = tab(2, "https://a.test/?ticket=/" + marker);
  assert.deepEqual(prepareWorkspace([regular, withSlash, tab(3)]).items.map((item) => item.id), [
    3,
  ]);
  for (
    const change of [{ incognito: true }, { hidden: true }, {
      cookieStoreId: "firefox-container-1",
    }]
  ) {
    const excluded = tab(2, "https://other.test/?ticket=" + marker, change);
    assert.deepEqual(prepareWorkspace([excluded, regular]).items.map((item) => item.id), [1]);
  }
  const excessive = Array.from({ length: 257 }, (_, i) => "ticket=sample" + i).join("&");
  for (
    const query of [
      "token=" + marker + "&bad=%",
      "ticket=" + marker + "&ticket=%2525252F",
      "ticket=" + marker + "&" + excessive,
    ]
  ) {
    assert.deepEqual(prepareWorkspace([regular, tab(2, "https://a.test/?" + query)]).items, []);
  }
  const large = tab(3, "https://example.test/?" + "长".repeat(Math.ceil(LIMITS.totalBytes / 3)));
  assert.throws(() => prepareWorkspace([regular, large]), /tabWorkspaceSizeLimit/);
});

Deno.test("读存储失败或响应结构异常均不能当成首次使用覆盖原记录", async () => {
  for (const value of [null, [], new Date(), { unexpected: [] }, undefined]) {
    const { api, save, state } = fixture();
    const before = await save();
    api.storage.local.get = () => {
      if (value === undefined) throw new Error("模拟本机存储不可用");
      return value;
    };
    await assert.rejects(save("新记录"), /tabWorkspaceReadFailed/);
    assert.equal(state.writes, 1);
    assert.deepEqual(state.local[WORKSPACE_KEY], before);
  }
});

Deno.test("新建、更名和存量统一拒绝不可见名称、控制字符及一次性字段", async () => {
  const { save, state, service } = fixture();
  const [group] = await save("随笔 🌿");
  for (
    const name of [
      "\u202e",
      "\u200b",
      "\u2066\u2069",
      "\u00ad",
      "\u3000\u3164",
      "\ufe0f",
      "\u2800",
      "\u0301",
      "\u0600",
      "读\u034f书",
      "https%3A%2F%2Fexample.test%2F",
      "一\u0000二",
      "\n资料",
      "资料\u2028条目",
      "阅读\u200b区",
      "123\u202c",
      "ticket=sample",
      "临时 otp:synthetic",
      "资料 %2574icket=sample",
    ]
  ) {
    await assert.rejects(save(name), /tabWorkspaceInvalidName/);
    await assert.rejects(service.rename(group, name), /tabWorkspaceInvalidName/);
    state.local[WORKSPACE_KEY] = [{ ...group, name }];
    await assert.rejects(service.list(), /tabWorkspaceInvalidData/);
    state.local[WORKSPACE_KEY] = [group];
  }
  assert.equal(state.writes, 1);
  for (const name of ["閱讀", "読書", "España", "English", "<b>阅读</b>"]) {
    assert.equal((await save(name))[0].name, name);
  }
});

Deno.test("存量校验拒绝伪造标识、同名、稀疏或超限项目，不展示、不重放、不覆盖", async () => {
  const { save, state, service } = fixture();
  const [group] = await save();
  const other = { ...group, id: crypto.randomUUID() };
  for (
    const raw of [
      undefined,
      [group, other],
      Object.assign([group], { notes: "额外资料" }),
      [{ ...group, urls: Object.assign([...group.urls], { title: "多出的标题" }) }],
      [{ ...group, id: "-".repeat(36) }],
      [{ ...group, id: "00000000-0000-0000-0000-000000000000" }],
      [{ ...group, urls: new Array(1) }],
      [{ ...group, urls: [tab(1).url, "https://a.test/?ticket=" + marker] }],
      [{ ...group, urls: ["https://a.test/" + "长".repeat(1400)] }],
      [{ ...group, urls: Array.from({ length: LIMITS.tabs + 1 }, (_, i) => tab(i).url) }],
      [{ ...group, urls: ["https://a.test/?" + "ticket=x&".repeat(260)] }],
      Array.from(
        { length: LIMITS.groups + 1 },
        (_, i) => ({ ...group, id: crypto.randomUUID(), name: String(i) }),
      ),
    ]
  ) {
    state.local[WORKSPACE_KEY] = raw;
    await assert.rejects(service.preview(group), /tabWorkspaceInvalidData/);
    await assert.rejects(service.restore(group, group.urls), /tabWorkspaceInvalidData/);
    await assert.rejects(save("新资料"), /tabWorkspaceInvalidData/);
    assert.equal(state.writes, 1);
    assert.deepEqual(state.created, []);
  }
});

Deno.test("单项字节上限保留等号，总量按整个 JSON 的 UTF-8 字节数核对", async () => {
  const prefix = "https://example.test/文";
  const url = prefix + "x".repeat(LIMITS.urlBytes - new TextEncoder().encode(prefix).length);
  const { save, state, service } = fixture([tab(1, url), tab(2, url + "1")]);
  assert.deepEqual((await save())[0].urls, [url]);
  const groups = Array.from({ length: 3 }, (_, n) => ({
    id: crypto.randomUUID(),
    name: "组" + n,
    urls: Array.from({ length: LIMITS.tabs }, (_, i) => "https://example.test/" + i + "/"),
  }));
  const size = () => new TextEncoder().encode(JSON.stringify(groups)).length;
  let remaining = LIMITS.totalBytes - size();
  for (const group of groups) {
    group.urls = group.urls.map((url) => {
      const extra = Math.min(remaining, LIMITS.urlBytes - url.length);
      remaining -= extra;
      return url + "x".repeat(extra);
    });
  }
  assert.equal(size(), LIMITS.totalBytes);
  state.local[WORKSPACE_KEY] = groups;
  const [renamed] = await service.rename(groups[0], "册0");
  const before = structuredClone(state.local);
  await assert.rejects(service.rename(renamed, "册0+"), /tabWorkspaceSizeLimit/);
  assert.deepEqual(state.local, before);
  state.local[WORKSPACE_KEY][0].name += "+";
  await assert.rejects(service.list(), /tabWorkspaceInvalidData/);
});

Deno.test("最后一组删除回执必须确认已移除键，空数组或无效响应均不算成功", async () => {
  for (const reply of [{ [WORKSPACE_KEY]: [] }, { [WORKSPACE_KEY]: undefined }, [], null]) {
    const { api, save, service, state } = fixture();
    const [group] = await save();
    const remove = api.storage.local.remove;
    api.storage.local.remove = (key) => {
      remove(key);
      api.storage.local.get = () => reply;
    };
    await assert.rejects(service.remove(group), /tabWorkspaceUnverified/);
    assert.equal(state.writes, 2);
  }
});
