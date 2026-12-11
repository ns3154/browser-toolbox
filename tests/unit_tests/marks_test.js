import "./test_helper.js";
import * as marks from "../../background_scripts/marks.js";

context("marks", () => {
  const createMark = async (markProperties, tabProperties) => {
    const mark = Object.assign({ scrollX: 0, scrollY: 0 }, markProperties);
    const tab = Object.assign({ url: "http://example.com" }, tabProperties);
    const sender = { tab: tab };
    await marks.create(mark, sender);
  };

  setup(() => {
    chrome.storage.session.clear();
    chrome.storage.session.set({ vimiumSecret: "secret" });
  });

  teardown(() => {
    chrome.storage.session.clear();
    chrome.storage.local.clear();
  });

  should("同一浏览器会话并发设置的标记在后台重启后仍使用原标签", async () => {
    const tab = { id: 2, url: "http://example.com" };
    await Promise.all(["A", "B"].map((markName) => createMark({ markName }, tab)));
    await chrome.storage.session.set({ vimiumSecret: "新后台" });
    stub(chrome.tabs, "get", () => tab);
    stub(chrome.tabs, "query", () => [{ ...tab, id: 1 }]);
    const focused = [];
    stub(chrome.tabs, "update", (id) => { focused.push(id); return tab; });
    for (const markName of ["A", "B"]) await marks.goto({ markName });
    assert.equal([2, 2], focused);
    await chrome.storage.session.clear();
    await marks.goto({ markName: "A" });
    assert.equal([2, 2, 1], focused);
  });

  should("旧格式标记只在原会话使用保存的标签 ID", async () => {
    const mark = { vimiumSecret: "secret", tabId: 2, url: "http://example.com", scrollX: 0, scrollY: 0 };
    await chrome.storage.local.set({ [marks.getLocationKey("A")]: mark });
    stub(chrome.tabs, "get", () => ({ id: 2, url: mark.url }));
    stub(chrome.tabs, "query", () => [{ id: 1, url: mark.url }]);
    const focused = [];
    stub(chrome.tabs, "update", (id) => { focused.push(id); return { id }; });
    await marks.goto({ markName: "A" });
    await chrome.storage.session.clear();
    await marks.goto({ markName: "A" });
    assert.equal([2, 1], focused);
  });

  should("goto a mark when its tab exists", async () => {
    await createMark({ markName: "A" }, { id: 1 });
    const tab = { url: "http://example.com" };
    stub(globalThis.chrome.tabs, "get", (id) => id == 1 ? tab : null);
    const updatedTabs = [];
    stub(globalThis.chrome.tabs, "update", (id, properties) => updatedTabs[id] = properties);
    await marks.goto({ markName: "A" });
    assert.isTrue(updatedTabs[1] && updatedTabs[1].active);
  });

  should("find a new tab if a mark's tab no longer exists", async () => {
    await createMark({ markName: "A" }, { id: 1 });
    const tab = { url: "http://example.com", id: 2 };
    stub(globalThis.chrome.tabs, "get", (_id) => {
      throw new Error();
    });
    stub(globalThis.chrome.tabs, "query", (_) => [tab]);
    const updatedTabs = [];
    stub(globalThis.chrome.tabs, "update", (id, properties) => updatedTabs[id] = properties);
    await marks.goto({ markName: "A" });
    assert.isTrue(updatedTabs[2] && updatedTabs[2].active);
  });

  should("重开全局标记在顶层页就绪后恢复一次，兼容页面先就绪的情况", async () => {
    await createMark({ markName: "A", scrollX: 40, scrollY: 960 }, { id: 1 });
    stub(chrome.tabs, "get", async () => null);
    stub(chrome.tabs, "query", async () => []);
    stub(chrome.tabs, "create", async () => ({ id: 3 }));
    const handlers = {};
    stub(globalThis, "tabLoadedHandlers", handlers);
    const domReady = () => {
      const loaded = handlers[3];
      delete handlers[3];
      return loaded?.();
    };
    for (const timing of ["等待页面", "已就绪", "探测期间就绪"]) {
      const restored = [];
      stub(chrome.tabs, "sendMessage", async (id, message, target) => {
        assert.equal(3, id);
        assert.equal({ frameId: 0 }, target);
        if (message.handler === "getScrollPosition") {
          if (timing === "等待页面") throw new Error("页面尚未监听");
          if (timing === "探测期间就绪") await domReady();
          return { scrollX: 0, scrollY: 0 };
        }
        restored.push(message);
      });
      await marks.goto({ markName: "A", tab: { id: 2, index: 0 } });
      if (timing === "等待页面") assert.equal([], restored);
      await domReady();
      assert.equal([{ handler: "setScrollPosition", scrollX: 40, scrollY: 960 }], restored);
    }
  });
});
