// SPDX-License-Identifier: GPL-3.0-or-later
// 使用内存端口和合成文档，不访问网页、外部存储或真实剪贴板。
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import "../../../lib/browser_toolbox/runtime/module_registry.js";
import "../../../lib/browser_toolbox/settings/site_rule_matcher.js";
import "../../../lib/browser_toolbox/settings/settings_policy.js";
import "../../../lib/browser_toolbox/tools/selection_quote.js";
import "../../../lib/browser_toolbox/tools/smart_selection.js";
import { SelectionClips } from "../../../background_scripts/browser_toolbox/smart_selection/selection_clips.js";
import { TabFullTextSearchCoordinator } from "../../../background_scripts/browser_toolbox/tabs/tab_full_text_search_coordinator.js";

const source = (id, url = "https://example.test/article") => ({
  id,
  title: "来源 [" + id + "]",
  url,
  incognito: false,
  windowId: 1,
  status: "complete",
  active: true,
});
const piece = (text, id) => SelectionClips.piece(text, source(id));

Deno.test("摘录分次加入、排序、合并与拆分保留各自出处，旧版本和失效预览不可重放", () => {
  const clips = new SelectionClips();
  const first = SelectionClips.piece(
    "  第一段\n<script>  ",
    source(1, "https://a.test/path?token=secretValue&lang=zh"),
  );
  const second = SelectionClips.piece(
    "![图](https://image.test/)",
    source(2, "https://b.test/session/private"),
  );
  const one = clips.add([first]);
  const two = clips.add([second]);
  assert.equal(one.groups.length, 1);
  assert.equal(two.groups[0][0].url, "https://a.test/path?lang=zh");
  assert.equal(two.groups[1][0].url, "");
  assert(!JSON.stringify(clips).includes("secretValue"));
  assert(!JSON.stringify(clips).includes("session/private"));
  assert(!JSON.stringify(two).includes("tabId"));
  assert.throws(() => clips.edit({ version: one.version, clipId: first.id, command: "delete" }), {
    code: "SOURCE_CHANGED",
  });
  const edit = (command, clipId) => clips.edit({ version: clips.version, command, clipId });
  edit("up", second.id);
  assert.deepEqual(clips.groups.flat(), [second, first]);
  edit("merge", second.id);
  const version = clips.version;
  const preview = clips.prepare({ version, notes: ["看 [链接](x)\n<img>", "备注二"] });
  assert(preview.sourceOmitted);
  assert.equal(clips.groups.length, 1);
  assert(!preview.markdown.includes("<img>"));
  assert(!preview.markdown.includes("<script>"));
  assert(!preview.markdown.includes("![图]"));
  assert(!preview.markdown.includes("[链接](x)"));
  assert(preview.markdown.includes("  第一段"));
  assert(preview.markdown.includes("b\\.test"));
  assert(preview.markdown.indexOf("b\\.test") < preview.markdown.indexOf("看 "));
  assert(preview.markdown.indexOf("看 ") < preview.markdown.indexOf("第一段"));
  assert(preview.markdown.indexOf("https://a.test") < preview.markdown.indexOf("备注二"));
  assert(preview.markdown.includes("备注二"));
  assert.equal(clips.confirm({ version, previewId: preview.previewId }).markdown, preview.markdown);
  edit("split", second.id);
  assert.throws(() => clips.confirm({ version, previewId: preview.previewId }), {
    code: "SOURCE_CHANGED",
  });
  edit("down", second.id);
  edit("delete", second.id);
  assert.deepEqual(clips.groups, [[first]]);
  clips.dispose();
  assert.deepEqual(clips.groups, []);
  assert.equal(clips.preview, null);
});

Deno.test("UTF-8 输出、备注、100 段预算和无痕限制在提交前整批检查", () => {
  const clips = new SelectionClips();
  const first = piece("测试", 1);
  clips.add([first]);
  assert.throws(() => SelectionClips.piece("无痕", { ...source(2), incognito: true }), {
    code: "INVALID_OPTIONS",
  });
  assert.throws(() => piece("界".repeat(22000), 1), { code: "LIMIT" });
  assert.throws(() => clips.prepare({ version: clips.version, notes: ["x".repeat(2001)] }), {
    code: "LIMIT",
  });
  assert.throws(() => clips.prepare({ version: clips.version, notes: [{}] }), {
    code: "INVALID_OPTIONS",
  });
  assert.throws(() => clips.add(Array.from({ length: 8 }, () => piece("a".repeat(65536), 2))), {
    code: "LIMIT",
  });
  assert.deepEqual(clips.groups, [[first]]);
  clips.add(Array.from({ length: 99 }, (_, i) => piece("文" + i, 2)));
  assert.throws(() => clips.add([piece("多余", 3)]), { code: "LIMIT" });
  assert.equal(clips.groups.length, 100);
  assert.equal(clips.groups[0][0].id, first.id);
});

function fixture(url = "https://site.test/notes?token=synthetic&view=1") {
  const pageUrl = "chrome-extension://test/pages/tab_full_text_search.html";
  const original = source(1, url);
  const ui = { ...source(99, pageUrl), active: false };
  const tabs = new Map([[original.id, original], [ui.id, ui]]);
  const messages = [];
  const events = {};
  const event = (name) => ({ addListener: (listener) => events[name] = listener });
  const frames = new Map(
    [...tabs].map((
      [tabId, tab],
    ) => [tabId, { url: tab.url, documentId: "doc-" + tabId, documentLifecycle: "active" }]),
  );
  const api = {
    runtime: { id: "test", getURL: (path) => "chrome-extension://test/" + path },
    webNavigation: { getFrame: ({ tabId }) => Promise.resolve(frames.get(tabId)) },
    windows: {
      get: () => Promise.resolve({ id: 1, focused: true, incognito: false, type: "normal" }),
    },
    tabs: {
      onMoved: event("moved"),
      onDetached: event("detached"),
      onRemoved: event("removed"),
      get: (id) => Promise.resolve({ ...tabs.get(id) }),
      query: () => Promise.resolve([...tabs.values()].filter((tab) => tab.active)),
      create: () => {
        throw Error("不能另开搜索页");
      },
      update: (id, change) => {
        if (change.active) { for (const tab of tabs.values()) tab.active = tab.id === id; }
        return Promise.resolve({ ...tabs.get(id) });
      },
    },
    permissions: { contains: () => Promise.resolve(true) },
  };
  let allowed = true, clock = 0;
  const settings = {
    general: { enabled: true },
    tools: {
      enabled: true,
      smartSelection: { enabled: true },
      tabFullTextSearch: { enabled: true },
    },
    siteRules: [],
  };
  const repository = {
    ensureLoaded: async () => {},
    getEffectiveSettings(url) {
      const effectiveModules = BrowserToolboxSettingsPolicy.resolveEffectiveModules(settings, url);
      if (url && !allowed) effectiveModules.tabFullTextSearch = false;
      return { ...settings, effectiveModules };
    },
  };
  const coordinator = new TabFullTextSearchCoordinator({
    api,
    repository,
    handoffTimeout: 1000,
    now: () => clock,
  });
  const sender = { id: "test", tab: ui, frameId: 0, documentId: "doc-99", url: pageUrl };
  const port = {
    sender,
    postMessage: (value) => messages.push(structuredClone(value)),
    disconnect() {},
  };
  const page = {
    alive: true,
    tabId: 99,
    windowId: 1,
    sourceWindowId: 1,
    sender,
    port,
    documentId: "doc-99",
    generation: 0,
    session: null,
  };
  coordinator.pages.set(99, page);
  let sequence = 0;
  const rpc = async (action, extra = {}) => {
    const id = "r" + (++sequence);
    await coordinator.uiMessage(page, { id, action, ...extra });
    return messages.find((item) => item.id === id);
  };
  const clip = (extra = {}) =>
    coordinator.openSelection({
      tab: { ...original },
      documentId: "doc-1",
      selectionId: crypto.randomUUID(),
      generation: 1,
      clipText: "  原文\n" + "段".repeat(700),
      verifySource: () => true,
      signal: new AbortController().signal,
      ...extra,
    });
  const addSearch = (contents) => {
    const row = {
      pageId: "page",
      attemptId: 1,
      tabId: 1,
      windowId: 1,
      expected: { tabId: 1, windowId: 1, incognito: false, url: original.url, documentId: "doc-1" },
      status: "complete",
      blocks: Object.keys(contents).map((blockId) => ({ blockId, hitIds: [] })),
      live: false,
      pendingRpc: new Map(),
      port: null,
    };
    const session = page.session = {
      page,
      id: crypto.randomUUID(),
      generation: ++page.generation,
      stopped: true,
      dead: false,
      query: "保留原查询",
      preview: null,
      pages: [row],
    };
    row.port = {
      postMessage(message) {
        if (message.action !== "extract") return;
        const blocks = [], failures = [];
        for (const blockId of message.blockIds) {
          const text = contents[blockId];
          if (text == null) failures.push({ blockId, reason: "SOURCE_CHANGED" });
          else blocks.push({ blockId, text });
        }
        queueMicrotask(() =>
          coordinator.scannerMessage(session, row, row.port, 1, {
            id: message.id,
            ok: true,
            value: { blocks, failures },
          })
        );
      },
      disconnect() {},
    };
    return { sessionId: session.id, generation: session.generation };
  };
  return {
    coordinator,
    page,
    original,
    ui,
    messages,
    rpc,
    clip,
    addSearch,
    frames,
    events,
    settings,
    advance(ms) {
      clock += ms;
    },
    revoke() {
      allowed = false;
      coordinator.policyChanged();
    },
    close() {
      coordinator.closePage(page, "CANCELLED");
    },
  };
}

Deno.test("划词分次追加不修改搜索，敏感内容、无痕、跨窗口与旧文档不能加入", async () => {
  const h = fixture();
  try {
    await h.rpc("helloHandoff");
    h.addSearch({ a: "现有段落" });
    assert.equal((await h.clip({ clipText: "token=synthetic-token" })).ok, false);
    assert.equal((await h.clip({ tab: { ...h.original, incognito: true } })).ok, false);
    assert.equal((await h.clip({ tab: { ...h.original, windowId: 2 } })).ok, false);
    assert.equal((await h.clip({ documentId: "old" })).ok, false);
    assert.equal(h.page.clips, undefined);
    const checks = [];
    const result = await h.clip({ verifySource: (active) => checks.push(active) });
    assert(result.ok, result.code);
    assert(checks.includes(true) && checks.includes(false));
    assert.equal(h.page.session.query, "保留原查询");
    assert.equal(h.page.clips.groups[0][0].text, "  原文\n" + "段".repeat(700));
    assert.equal(h.page.clips.groups[0][0].url, "https://site.test/notes?view=1");
    assert(h.messages.some((m) => m.type === "clipsAdded"));
    assert(!h.messages.some((m) => m.type === "handoffOffered"));
    h.original.active = true;
    h.ui.active = false;
    assert((await h.clip({ clipText: "下一段" })).ok);
    assert.equal(h.page.clips.groups.length, 2);
    h.revoke();
    assert.equal(h.page.clips.groups.length, 0);
    assert(h.messages.some((m) => m.type === "clipsRevoked"));
  } finally {
    h.close();
  }
});

async function prepareClips(h, fromSelection = true) {
  if (fromSelection) {
    await h.rpc("helloHandoff");
    assert((await h.clip({ clipText: "划词段落" })).ok);
  } else {
    const session = h.addSearch({ a: "勾选段落" });
    const preview = await h.rpc("extract", { ...session, blockIds: ["a"] });
    const added = await h.rpc("addClips", {
      ...session,
      previewId: preview.value.previewId,
      acceptPartial: false,
    });
    assert(added.ok);
    await h.rpc("dispose", session);
  }
  const version = h.page.clips.version;
  const preview = await h.rpc("previewClips", { version, notes: ["摘录备注"] });
  assert(preview.ok);
  return { version, previewId: preview.value.previewId };
}

Deno.test("两种入口都不能因删除敏感路径或参数而漏掉站点撤权，旧预览立即作废", async () => {
  for (const fromSelection of [true, false]) {
    for (
      const [path, pattern] of [
        ["/notes", "https://site.test/*"],
        ["/session/hidden", "https://site.test/*"],
        ["/session/hidden", "https://site.test/session/*"],
        ["/notes?state=hidden", "https://site.test/notes?state=*"],
      ]
    ) {
      const h = fixture("https://site.test" + path);
      try {
        const key = await prepareClips(h, fromSelection);
        assert(!JSON.stringify(h.page.clips).includes("hidden"));
        assert(!JSON.stringify(h.page.clips.snapshot()).includes("policyVersion"));
        h.settings.siteRules = [{ pattern, modules: { tabFullTextSearch: false } }];
        assert(
          !h.coordinator.repository.getEffectiveSettings(h.original.url).effectiveModules
            .tabFullTextSearch,
        );
        // 同时覆盖策略事件和事件尚未抵达时主动确认的同步复核。
        if (fromSelection) h.coordinator.policyChanged();
        assert.equal((await h.rpc("confirmClips", key)).code, "SOURCE_CHANGED");
        assert.equal(h.page.clips.groups.length, 0);
        assert.equal(h.page.clips.preview, null);
        assert(h.messages.some((m) => m.type === "clipsRevoked"));
      } finally {
        h.close();
      }
    }
  }
});

Deno.test("修改主题或无关站点不丢摘录，划词规则变化只影响划词段落", async () => {
  for (const fromSelection of [true, false]) {
    const h = fixture("https://site.test/notes?state=hidden");
    try {
      const key = await prepareClips(h, fromSelection);
      h.settings.general.theme = "dark";
      h.settings.siteRules = [
        { pattern: "https://other.test/*", enabled: false },
        { pattern: "https://site.test/*", modules: { mouse: false } },
      ];
      h.coordinator.policyChanged();
      assert((await h.rpc("confirmClips", key)).ok);
      h.settings.siteRules.push({
        pattern: "https://site.test/notes?state=*",
        modules: { smartSelection: false },
      });
      h.coordinator.policyChanged();
      assert.equal((await h.rpc("confirmClips", key)).ok, !fromSelection);
    } finally {
      h.close();
    }
  }
});

Deno.test("同窗重排结果页保留摘录、备注和预览，移窗或关闭立即清空", async () => {
  for (const change of ["detached", "removed", "moved"]) {
    const h = fixture();
    try {
      const key = await prepareClips(h);
      const clips = h.page.clips;
      h.events.moved(h.ui.id, { windowId: 1, fromIndex: 2, toIndex: 0 });
      assert((await h.rpc("confirmClips", key)).value.markdown.includes("摘录备注"));
      h.events[change](h.ui.id, { windowId: 2, oldWindowId: 1 });
      assert(!h.page.alive);
      assert.equal(clips.groups.length, 0);
      assert.equal(clips.preview, null);
      assert.equal(h.coordinator.clipRuleIds.size, 0);
    } finally {
      h.close();
    }
  }
});

Deno.test("第八分钟刷新和自动拒绝交接不续期，满十分钟的主动保留不能复活摘录", async () => {
  const h = fixture();
  try {
    const init = await h.rpc("init");
    assert(init.ok);
    assert.equal(init.idleDeadline, 600000);
    assert.deepEqual(init.value, {
      hasSourceWindow: true,
      hasSelected: false,
      selectedCount: 0,
      offeredSelectedCount: 0,
      scopes: ["current", "all"],
    });
    await prepareClips(h);
    const clips = h.page.clips;
    const passive = () => h.rpc("heartbeat", { activitySeq: 0 });
    h.advance(479999);
    assert.equal((await passive()).idleDeadline, 600000);
    h.advance(1);
    const warning = await passive();
    assert(warning.ok);
    assert.deepEqual(warning.value, {});
    assert.equal(warning.idleDeadline - h.coordinator.now(), 120000);
    assert.equal((await h.rpc("init")).idleDeadline, 600000);
    assert((await h.rpc("helloHandoff")).ok);
    h.original.active = true;
    h.ui.active = false;
    const post = h.page.port.postMessage;
    let rejected;
    h.page.port.postMessage = (message) => {
      post(message);
      if (message.type === "handoffOffered") {
        rejected = h.rpc("rejectHandoff", { requestId: message.requestId });
      }
    };
    const result = await h.clip({ clipText: undefined, query: "示例短语", autoStart: false });
    assert.equal(result.code, "CANCELLED");
    assert((await rejected).ok);
    h.advance(119999);
    assert.equal((await passive()).idleDeadline, 600000);
    assert.equal(clips.groups.length, 1);
    h.advance(1);
    assert.equal(await h.rpc("heartbeat", { activitySeq: 1 }), undefined);
    assert.equal(clips.groups.length, 0);
    assert.equal(clips.preview, null);
    assert.equal(h.messages.at(-1).reason, "TIMEOUT");
  } finally {
    h.close();
  }
});

Deno.test("主动输入和临界前继续保留各续期一次，休眠后迟到的心跳不能恢复", async () => {
  const h = fixture();
  try {
    await prepareClips(h);
    const beat = (activitySeq) => h.rpc("heartbeat", { activitySeq });
    h.advance(480000);
    assert.equal((await beat(1)).idleDeadline, 1080000);
    h.advance(599999);
    assert.equal((await beat(2)).idleDeadline, 1679999);
    h.advance(480000);
    assert.equal((await beat(2)).idleDeadline, 1679999);
    assert.equal((await beat(1)).idleDeadline, 1679999);
    assert.equal(h.page.clips.groups.length, 1);
    h.advance(120001);
    assert.equal(await beat(3), undefined);
    assert.equal(h.page.clips, null);
    assert.equal(h.messages.at(-1).reason, "TIMEOUT");
  } finally {
    h.close();
  }
});

Deno.test("划词追加同步新期限，提醒期间撤权清空且断连后拒绝续期", async () => {
  const h = fixture();
  try {
    const port = h.page.port;
    h.page.port = null;
    h.page.firstDocumentId = h.page.documentId;
    port.name = "browser-toolbox.tab-full-text-search.v1";
    port.onDisconnect = { addListener: (listener) => h.events.disconnect = listener };
    port.onMessage = { addListener: (listener) => h.events.message = listener };
    assert(h.coordinator.connect(port));
    await h.rpc("init");
    h.advance(599999);
    await prepareClips(h);
    const push = h.messages.find((m) => m.type === "clipsAdded");
    assert.equal(push.idleDeadline, 1199999);
    assert(!Object.hasOwn(push.value, "idleDeadline"));
    h.advance(480000);
    const clips = h.page.clips;
    h.revoke();
    assert.equal(clips.groups.length, 0);
    assert.equal(clips.preview, null);
    assert.equal(h.page.idleDeadline, push.idleDeadline);
    h.events.disconnect();
    assert.equal(h.page.clips, null);
    assert(!h.coordinator.pages.has(h.page.tabId));
    assert.equal(await h.rpc("heartbeat", { activitySeq: 1 }), undefined);
    assert.equal(h.messages.at(-1).reason, "SESSION_ENDED");
  } finally {
    h.close();
  }
});

Deno.test("定时器延迟时旧预览、活动心跳及等待中的授权都不能延长已满十分钟的会话", async () => {
  for (const action of ["confirmClips", "heartbeat", "openClipsDraft", "等待授权"]) {
    const h = fixture();
    try {
      const key = await prepareClips(h);
      const clips = h.page.clips;
      h.advance(599999);
      assert((await h.rpc("heartbeat", { activitySeq: 0 })).ok);
      if (action === "等待授权") {
        h.coordinator.repository.ensureLoaded = () => h.advance(600000);
      } else h.advance(1);
      const result = action === "heartbeat"
        ? await h.rpc(action, { activitySeq: 1 })
        : await h.rpc(action === "等待授权" ? "confirmClips" : action, key);
      assert(!result?.ok);
      assert(!h.page.alive);
      assert.equal(clips.preview, null);
      assert.equal(clips.groups.length, 0);
      assert.equal(
        h.messages.filter((m) => m.type === "sessionEnded" && m.reason === "TIMEOUT").length,
        1,
      );
    } finally {
      h.close();
    }
  }
});

Deno.test("提取须再次比对原文，部分失效须显式确认，换代后仅保留主动加入的快照", async () => {
  const h = fixture();
  try {
    const contents = { a: "正文甲", b: "正文乙", c: null };
    const session = h.addSearch(contents);
    const extract = () => h.rpc("extract", { ...session, blockIds: ["b", "c", "a"] });
    const initial = await extract();
    const args = { ...session, previewId: initial.value.previewId, acceptPartial: false };
    h.advance(480000);
    assert.equal((await h.rpc("addClips", args)).code, "INVALID_OPTIONS");
    assert.equal(h.page.idleDeadline, 600000);
    args.acceptPartial = true;
    contents.a = "已经更改";
    assert.equal((await h.rpc("addClips", args)).code, "SOURCE_CHANGED");
    assert.equal(h.page.clips, undefined);
    args.previewId = (await extract()).value.previewId;
    assert.equal((await h.rpc("addClips", { ...args, markdown: "自报" })).code, "INVALID_OPTIONS");
    const added = await h.rpc("addClips", args);
    assert(added.ok);
    assert.equal((await h.rpc("heartbeat", { activitySeq: 0 })).idleDeadline, 1080000);
    assert.deepEqual(added.value.groups.map(([part]) => part.text), ["已经更改", "正文乙"]);
    assert.equal((await h.rpc("addClips", args)).code, "SOURCE_CHANGED");
    await h.rpc("dispose", session);
    const second = h.addSearch({ d: "新搜索" });
    const preview = await h.rpc("extract", { ...second, blockIds: ["d"] });
    const next = await h.rpc("addClips", {
      ...second,
      previewId: preview.value.previewId,
      acceptPartial: false,
    });
    const version = next.value.version;
    assert.equal(next.value.groups.length, 3);
    assert.equal(
      (await h.rpc("editClips", {
        version: version - 1,
        clipId: added.value.groups[0][0].id,
        command: "delete",
      })).code,
      "SOURCE_CHANGED",
    );
    assert.equal(
      (await h.rpc("previewClips", { version, notes: ["", "", ""], url: "额外字段" })).code,
      "INVALID_OPTIONS",
    );
    const ready = await h.rpc("previewClips", { version, notes: ["甲注", "", "新注"] });
    assert(ready.ok);
    const key = { version, previewId: ready.value.previewId };
    assert((await h.rpc("confirmClips", key)).value.markdown.includes("甲注"));
    let count = 0;
    h.coordinator.draft = {
      async open(data) {
        count++;
        assert.equal(data.markdown, ready.value.markdown);
        assert(await h.coordinator.draftCurrent(data));
        assert(!await h.coordinator.draftCurrent({ ...data, generation: 0 }));
        assert(
          !await h.coordinator.draftCurrent({
            ...data,
            sender: { ...data.sender, documentId: "伪造" },
          }),
        );
        assert.equal((await h.rpc("openClipsDraft", key)).code, "BUSY");
        return { ok: false, code: "RESULT_UNKNOWN" };
      },
    };
    assert.equal((await h.rpc("openClipsDraft", key)).code, "RESULT_UNKNOWN");
    assert.equal((await h.rpc("openClipsDraft", key)).code, "RESULT_UNKNOWN");
    assert.equal(count, 1);
    const clips = h.page.clips;
    await h.rpc("dispose", second);
    assert.equal(clips.groups.length, 3);
    h.coordinator.permissionRemoved({ origins: ["https://site.test/*"] });
    assert.equal(clips.groups.length, 0);
    assert.equal((await h.rpc("confirmClips", key)).code, "SOURCE_CHANGED");
  } finally {
    h.close();
  }
});

async function withClipsPage(run) {
  const html = await Deno.readTextFile(
    new URL("../../../pages/tab_full_text_search.html", import.meta.url),
  );
  const dom = new JSDOM(html, { url: "https://fixture.invalid/", pretendToBeVisual: true });
  const win = dom.window, doc = win.document;
  const h = fixture(), calls = [], copies = [], saves = [];
  // 页面直接比较毫秒时间戳，合成后台也从当前时间起算。
  h.advance(Date.now());
  const $ = (selector) => doc.querySelector(selector);
  const all = (selector) => [...doc.querySelectorAll(selector)];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const wait = async (fn) => {
    for (let i = 0; i < 100; i++) {
      if (fn()) return;
      await tick();
    }
    throw Error("合成端口未到达预期状态");
  };
  for (const dialog of all("dialog")) {
    dialog.showModal = () => dialog.open = true;
    dialog.close = () => dialog.open = false;
  }
  doc.elementFromPoint = () => null;
  Object.defineProperty(win.navigator, "clipboard", {
    value: { writeText: (text) => copies.push(text) },
  });
  let download, finishRevocation;
  const revoked = new Promise((resolve) => finishRevocation = resolve);
  win.HTMLAnchorElement.prototype.click = function () {
    saves.push([this.href, this.download]);
  };
  let listener, disconnect, delayedAction, delayedReply, fireTimeout, rejectRequest;
  const schedule = globalThis.setTimeout;
  h.page.port.postMessage = (message) => {
    const reply = structuredClone(message);
    if (delayedAction && calls.find((call) => call.id === message.id)?.action === delayedAction) {
      delayedReply = reply;
    } else queueMicrotask(() => listener(reply));
  };
  const delay = async (action, trigger, { timeout = true, reject = false } = {}) => {
    rejectRequest = reject;
    delayedAction = action;
    trigger();
    await wait(() => delayedReply && fireTimeout);
    assert.equal(delayedReply.ok, !reject);
    delayedAction = null;
    if (timeout) fireTimeout();
    await tick();
    return () => listener(delayedReply);
  };
  const port = {
    onMessage: { addListener: (fn) => listener = fn },
    onDisconnect: { addListener: (fn) => disconnect = fn },
    postMessage(request) {
      calls.push(request);
      if (rejectRequest && delayedAction === request.action) {
        h.page.port.postMessage({ id: request.id, ok: false, code: "SOURCE_CHANGED" });
        return;
      }
      if (request.action === "start") {
        const current = h.addSearch({ full: "结果中的完整段落" });
        const pages = [{
          pageId: "page",
          attemptId: 1,
          title: "合成网页",
          status: "complete",
          matchCount: 1,
          blocks: [{ blockId: "full", snippets: [{ text: "摘要", spans: [] }], hitIds: [] }],
        }];
        h.page.port.postMessage({ id: request.id, ok: true, value: { ...current, pages } });
        return;
      }
      void h.coordinator.uiMessage(h.page, request);
    },
    disconnect() {},
  };
  const globals = {
    window: win,
    document: doc,
    navigator: win.navigator,
    setTimeout(fn, ms, ...args) {
      const timer = schedule(fn, ms, ...args);
      if (delayedAction && ms === 30000 && !fireTimeout) {
        fireTimeout = () => {
          clearTimeout(timer);
          fn(...args);
        };
      }
      return timer;
    },
    URL: class extends URL {
      static createObjectURL(blob) {
        download = blob;
        return "blob:https://fixture.invalid/save";
      }
      static revokeObjectURL(url) {
        finishRevocation(url);
      }
    },
    chrome: { runtime: { connect: () => port }, extension: { inIncognitoContext: false } },
    BrowserToolboxI18n: {
      message: (key) => key === "tabFullTextClipsCount" ? "摘录 {count}" : key,
      applyStoredLocale: async () => {},
    },
    BrowserToolboxTheme: { applyStoredTheme: async () => {}, watchTheme() {} },
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  };
  const saved = new Map();
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    await import("../../../pages/tab_full_text_search/tab_full_text_search.js?selection-clips=" + crypto.randomUUID());
    await wait(() => h.page.handoffReady);
    $("#search-query").value = "未提交的查询";
    const add = async (text) => {
      h.original.active = true;
      h.ui.active = false;
      assert((await h.clip({ clipText: text })).ok);
      await tick();
    };
    await add("<img onerror=bad>\n第一段");
    assert.equal($("#clips-list img"), null);
    $(".clip-note").value = "第一段备注 [x](link)";
    await add("第二段");
    assert.equal($("#search-query").value, "未提交的查询");
    assert.equal($("#clips-summary").textContent, "摘录 2");
    assert(!calls.some((call) => call.action === "start"));
    assert(!copies.length);
    const action = (name) => $('.clip-group button[data-action="' + name + '"]');
    await run({
      $,
      all,
      h,
      doc,
      win,
      wait,
      tick,
      add,
      action,
      calls,
      copies,
      saves,
      revoked,
      disconnect,
      delay,
      get download() {
        return download;
      },
    });
  } finally {
    win.dispatchEvent(new win.Event("pagehide"));
    h.close();
    await tick();
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

Deno.test("真实结果页界面分次追加、输入备注、移动、合并、预览、复制和断连清理", async () => {
  await withClipsPage(async (f) => {
    const { $, all, doc, win, wait, add, action, copies, saves, revoked, disconnect } = f;
    action("down").click();
    await wait(() => $(".clip-piece blockquote").textContent === "第二段");
    assert.equal(all(".clip-note")[1].value, "第一段备注 [x](link)");
    action("merge").click();
    await wait(() => !!action("split"));
    assert.equal($("#clips-summary").textContent, "摘录 1");
    $("#preview-clips").click();
    await wait(() => !!$("#extract-content").value);
    assert($('[data-action="add-clips"]').hidden);
    const markdown = $("#extract-content").value;
    assert(markdown.includes("第一段备注") && !markdown.includes("<img"));
    assert(markdown.indexOf("第二段") < markdown.indexOf("第一段"));
    assert(!markdown.includes("token=synthetic"));
    $('[data-action="copy-extract"]').click();
    await wait(() => copies.length);
    assert.equal(copies[0], markdown);
    await add("第三段");
    assert.equal($("#extract-content").value, "");
    assert($('[data-action="copy-extract"]').disabled);
    $('[data-action="close-extract"]').click();
    action("split").click();
    await wait(() => all(".clip-group").length === 3);
    action("delete").click();
    await wait(() => all(".clip-group").length === 2);
    assert.equal($(".clip-note").value, "第一段备注 [x](link)");
    assert.equal(doc.activeElement, $(".clip-piece blockquote"));
    $("#search-form").dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await wait(() => !!$('[data-role="select-block"]'));
    $('[data-role="select-block"]').click();
    $("#preview-excerpts").click();
    const addClips = $('[data-action="add-clips"]');
    await wait(() => !addClips.hidden && !addClips.disabled);
    assert($("#extract-content").value.includes("结果中的完整段落"));
    addClips.click();
    await wait(() => !$("#extract-dialog").open && all(".clip-group").length === 3);
    assert($('[data-role="select-block"]').checked);
    assert.equal(all(".clip-piece blockquote").at(-1).textContent, "结果中的完整段落");
    assert.equal($(".clip-note").value, "第一段备注 [x](link)");
    $("#preview-clips").click();
    await wait(() => !!$("#extract-content").value);
    assert.equal(f.download, undefined);
    $('[data-action="download-extract"]').click();
    await wait(() => saves.length === 1);
    assert.equal(await f.download.text(), $("#extract-content").value);
    assert.equal(f.download.type, "text/markdown;charset=utf-8");
    assert.deepEqual(saves, [["blob:https://fixture.invalid/save", "browser-toolbox-excerpts.md"]]);
    assert.equal(await revoked, saves[0][0]);
    win.dispatchEvent(new win.PageTransitionEvent("pagehide", { persisted: true }));
    assert.equal($("#extract-content").value, "");
    assert.equal($("#extract-dialog").open, false);
    assert.equal($("#search-query").value, "");
    disconnect();
    assert($("#selection-clips").hidden);
    assert.equal($("#clips-list").textContent, "");
    assert.equal($(".clip-note"), null);
  });
});

for (const action of ["editClips", "addClips"]) {
  Deno.test(action + " 超时后迟到成功只更新一次，保留当前预览、焦点和备注", async () => {
    await withClipsPage(async (f) => {
      const { $, all, h, doc, win, wait, delay, calls } = f;
      if (action === "editClips") {
        const reply = await delay(action, () => f.action("down").click());
        assert.equal(h.page.clips.groups[0][0].text, "第二段");
        const note = $(".clip-note");
        note.focus();
        note.value = "第一段备注，迟到前继续编辑";
        note.setSelectionRange(2, 3);
        reply();
        assert.equal(doc.activeElement, all(".clip-note")[1]);
        assert.equal(doc.activeElement.selectionStart, 2);
        assert.equal(doc.activeElement.selectionEnd, 3);
        assert.equal(doc.activeElement.value, note.value);
      } else {
        $("#search-form").dispatchEvent(
          new win.Event("submit", { bubbles: true, cancelable: true }),
        );
        await wait(() => !!$('[data-role="select-block"]'));
        $('[data-role="select-block"]').click();
        $("#preview-excerpts").click();
        const control = $('[data-action="add-clips"]');
        await wait(() => !control.hidden && !control.disabled);
        const reply = await delay(action, () => control.click());
        assert.equal(h.page.clips.groups.length, 3);
        const close = $('[data-action="close-extract"]');
        close.focus();
        reply();
        assert(control.disabled);
        assert($("#extract-dialog").open);
        assert.equal(doc.activeElement, close);
        assert($('[data-role="select-block"]').checked);
        close.click();
      }
      assert.deepEqual(
        all(".clip-piece blockquote").map((node) => node.textContent),
        h.page.clips.groups.flat().map((piece) => piece.text),
      );
      $("#preview-clips").click();
      await wait(() => !!$("#extract-content").value);
      assert.equal($("#extract-content").value, h.page.clips.preview.markdown);
      assert($("#extract-content").value.includes("第一段备注"));
      assert.equal(calls.filter((request) => request.action === action).length, 1);
      assert.equal(f.copies.length + f.saves.length, 0);
    });
  });
}

Deno.test("迟到的旧版本不得覆盖撤权、断连或睡眠后过期的结果页", async () => {
  for (const change of ["撤权", "断连", "到期"]) {
    await withClipsPage(async (f) => {
      const reply = await f.delay("editClips", () => f.action("down").click());
      const now = Date.now;
      try {
        if (change === "撤权") {
          f.h.revoke();
          await f.tick();
        } else if (change === "断连") f.disconnect();
        else Date.now = () => now() + 601000;
        reply();
        assert(f.$("#selection-clips").hidden);
        assert.equal(f.$("#clips-list").textContent, "");
        assert.equal(f.$("#extract-content").value, "");
        assert.equal(f.$(".clip-note"), null);
      } finally {
        Date.now = now;
      }
    });
  }
});

for (const timeout of [false, true]) {
  for (const reject of [false, true]) {
    Deno.test(`删除${timeout ? "超时后迟到" : "在途"}${reject ? "失败" : "成功"}时仅保护目标组的备注`, async () => {
      await withClipsPage(async (f) => {
        const { $, all, action, delay, tick, calls } = f;
        const [first, second] = all(".clip-note");
        if (!reject) first.value = "";
        const reply = await delay("editClips", () => {
          action("delete").click();
          if (reject) {
            assert($("#clip-delete-dialog").open);
            $("#confirm-clip-delete").click();
          } else assert(!$("#clip-delete-dialog").open);
        }, { timeout, reject });
        assert(first.readOnly);
        assert(!second.readOnly);
        second.focus();
        second.value = "保留另一条新备注";
        action("delete").click();
        assert(!$("#clip-delete-dialog").open);
        assert.equal(calls.filter((call) => call.action === "editClips").length, 1);
        reply();
        await tick();
        const notes = all(".clip-note");
        assert.equal(notes.length, reject ? 2 : 1);
        assert(notes.every((note) => !note.readOnly));
        if (reject) assert.equal(notes[0].value, "第一段备注 [x](link)");
        assert.equal(notes.at(-1).value, "保留另一条新备注");
        assert.equal(f.doc.activeElement, notes.at(-1));
      });
    });
  }
}

Deno.test("合并组整组保护，更新的摘录快照可解除保护，迟到失败不能再锁定", async () => {
  await withClipsPage(async ({ $, all, action, wait, delay, add, tick }) => {
    action("merge").click();
    await wait(() => !!action("split"));
    const reply = await delay("editClips", () => {
      action("delete").click();
      $("#confirm-clip-delete").click();
    }, { reject: true });
    assert.equal(all(".clip-note[readonly]").length, 2);
    await add("新摘录");
    assert.equal(all(".clip-note").length, 3);
    assert.equal(all(".clip-note[readonly]").length, 0);
    reply();
    await tick();
    assert.equal(all(".clip-note[readonly]").length, 0);
    assert.equal($(".clip-note").value, "第一段备注 [x](link)");
  });
});
