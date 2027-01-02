// SPDX-License-Identifier: GPL-3.0-or-later
import assert from "node:assert/strict";
import { ToolPageSource } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source.js";
import { forget } from "../../../background_scripts/browser_toolbox/page_actions/tool_page_source_authority.js";
import { createPageSource } from "../../../pages/tools/studio/shared/page/page_source.js";
import { origin } from "../../e2e/studio/15/fixture.js";

// 浏览器身份、窗口事件与文档标识是隔离桩。候选表、所有者验证、前后台切换和失效走真实 P。
async function fixture(test) {
  const event = () => {
    const callbacks = [];
    return {
      addListener: (f) => callbacks.push(f),
      fire: (...args) => callbacks.forEach((f) => f(...args)),
    };
  };
  const owner = {
    id: 1,
    windowId: 3,
    incognito: false,
    url: "chrome-extension://abc/pages/tools/index.html",
    active: true,
  };
  const tab = { id: 2, windowId: 3, incognito: false, url: origin, active: false };
  const sender = { tab: owner, id: "abc", frameId: 0, documentId: "owner", url: owner.url };
  const flags = {
    enabled: true,
    site: true,
    sourceDoc: "page",
    context: "owner",
    calls: [],
    focused: true,
  };
  const api = {
    tabs: {
      query: ({ active }) => [owner, tab].filter((t) => !active || t.active),
      get: (id) => id === 1 ? owner : tab,
      update: (id, opts) => {
        flags.calls.push([id, opts]);
        owner.active = id === 1;
        tab.active = id === 2;
        api.tabs.onActivated.fire({ tabId: id, windowId: 3 });
        flags.change?.();
      },
      onActivated: event(),
      onRemoved: event(),
      onUpdated: event(),
    },
    windows: { get: () => ({ id: 3, incognito: false, type: "normal", focused: flags.focused }) },
    permissions: { onRemoved: event() },
    webNavigation: { onCommitted: event() },
    runtime: { id: "abc", getURL: (file) => "chrome-extension://abc/" + file },
  };
  const service = new ToolPageSource({
    api,
    registry: { isActive: (id) => flags.enabled && ["link.extract", "page.read"].includes(id) },
    authority: { active: () => ({ documentId: flags.context, url: owner.url, frameId: 0 }) },
    repository: {
      ensureLoaded() {},
      getEffectiveSettings: (url) => ({
        tools: { enabled: true },
        effectiveModules: { enabled: !url || flags.site },
      }),
    },
    capture: {
      current: () => ({ tab, frame: { url: tab.url, documentId: flags.sourceDoc } }),
      bind: (_, candidate) => ({ ...candidate, marker: "marker" }),
      verify: (ref) => {
        if (ref.documentId !== flags.sourceDoc) {
          throw Object.assign(Error(), { code: "SOURCE_CHANGED" });
        }
        return tab;
      },
      execute() {
        flags.calls.push("非法读取");
        throw Error("不得注入读取");
      },
    },
  });
  const signal = new AbortController().signal;
  const toolId = "link.extract";
  const [choice] = await service.handle(sender, { op: "list", toolId }, signal);
  const sourceId = choice.sourceId;
  const run = (patch = {}, who = sender) =>
    service.handle(who, { op: "reselect", toolId, sourceId, ...patch }, signal);
  try {
    await test({ service, api, run, flags, sender, owner, tab, sourceId });
  } finally {
    for (const key of service.candidates.keys()) forget(service.candidates, key);
  }
}
Deno.test("15 聚焦仅返回成功标记，不读取、不续抓、候选只用一次", () =>
  fixture(async ({ run, flags, owner, tab, service }) => {
    assert.deepEqual(await run(), { focused: true });
    assert.deepEqual(flags.calls, [[2, { active: true }]]);
    assert.equal(service.candidates.size, 0);
    assert.equal(service.tasks.size, 0);
    owner.active = true;
    tab.active = false;
    await assert.rejects(run(), { code: "TRANSFER_EXPIRED" });
    assert.equal(flags.calls.length, 1);
  }));
Deno.test("15 拒绝未授权、非顶层、不同工具、夹带范围、跨文档与隐私上下文", () =>
  fixture(async ({ run, sender, flags }) => {
    for (
      const patch of [{ toolId: "page.read" }, { sourceId: "unknown" }, { scope: "page" }, {
        assetId: "x",
      }, { op: "reselect", tabId: 2 }]
    ) await assert.rejects(run(patch));
    for (
      const patch of [{ id: "other" }, { frameId: 1 }, { documentId: "different" }, {
        tab: { ...sender.tab, incognito: true },
      }]
    ) await assert.rejects(run({}, { ...sender, ...patch }));
    assert.deepEqual(flags.calls, []);
  }));
Deno.test("15 导航、同址换文档、撤权、停用、站点拒绝、换窗、过期均不切页", async () => {
  for (
    const change of [
      ({ api }) => api.webNavigation.onCommitted.fire({ tabId: 2, frameId: 0 }),
      ({ api }) => api.permissions.onRemoved.fire(),
      ({ tab }) => tab.url += "#changed",
      ({ flags }) => flags.sourceDoc = "new",
      ({ flags }) => flags.context = "another",
      ({ flags }) => flags.enabled = false,
      ({ flags }) => flags.site = false,
      ({ flags }) => flags.focused = false,
      ({ tab }) => tab.windowId = 4,
      ({ tab }) => tab.incognito = true,
      ({ service, sourceId }) => service.candidates.get(sourceId).expires = 0,
    ]
  ) {
    await fixture(async (data) => {
      change(data);
      await assert.rejects(data.run());
      assert.deepEqual(data.flags.calls, []);
    });
  }
});
Deno.test("15 切页中撤权仍失败，客户端禁止其他工具发起重选", async () => {
  await fixture(async ({ flags, api, run, service }) => {
    flags.change = () => api.permissions.onRemoved.fire();
    await assert.rejects(run(), { code: "RESTRICTED_PAGE" });
    assert.deepEqual(flags.calls, [[2, { active: true }]]);
    assert.equal(service.tasks.size, 0);
  });
  const page = createPageSource({ toolId: "page.read" });
  await assert.rejects(page.reselect({ sourceId: "any" }), { code: "INVALID_OPTIONS" });
  page.dispose();
});
Deno.test("15 前后台真协议经隔离端口桩只传候选和聚焦状态", () =>
  fixture(async ({ service, sourceId, sender, flags }) => {
    const event = () => {
      const handlers = new Set();
      return {
        addListener: (f) => handlers.add(f),
        removeListener: (f) => handlers.delete(f),
        send: (value) =>
          queueMicrotask(() => {
            for (const fn of [...handlers]) fn(structuredClone(value));
          }),
      };
    };
    const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
    const sent = [];
    globalThis.chrome = {
      runtime: {
        connect: ({ name }) => {
          const request = event(), response = event(), disconnected = event();
          const disconnect = () => disconnected.send();
          service.connect({
            name,
            sender,
            onMessage: request,
            onDisconnect: disconnected,
            disconnect,
            postMessage: response.send,
          });
          return {
            onMessage: response,
            onDisconnect: disconnected,
            disconnect,
            postMessage: (m) => {
              sent.push(m);
              request.send(m);
            },
          };
        },
      },
    };
    const page = createPageSource({ toolId: "link.extract" });
    try {
      assert.deepEqual(await page.reselect({ sourceId }), { focused: true });
      assert.deepEqual(sent, [{ toolId: "link.extract", op: "reselect", sourceId }, {
        type: "ack",
        seq: 0,
      }]);
      assert.deepEqual(flags.calls, [[2, { active: true }]]);
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      page.dispose();
      if (previous) Object.defineProperty(globalThis, "chrome", previous);
      else delete globalThis.chrome;
    }
  }));
