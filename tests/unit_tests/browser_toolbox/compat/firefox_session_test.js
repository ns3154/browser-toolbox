// SPDX-License-Identifier: GPL-3.0-or-later
import "../../test_helper.js";
import { clearLegacyFirefoxSession, installFirefoxSession } from "../../../../background_scripts/browser_toolbox/tabs/firefox_session.js";

context("Firefox 会话存储", () => {
  should("后台保留原生会话区，只向网页提供当前上下文需要的字段", async () => {
    const token = "browserToolboxToolInput:" + "1".repeat(32);
    const normal = "findModeRawQueryList", privateKey = "findModeRawQueryListIncognito";
    const values = { [token]: { input: "临时选区" }, [normal]: [], [privateKey]: ["无痕查询"], mapKeyRegistry: {} };
    const session = {
      get: async (keys) => Object.fromEntries([].concat(keys).filter((key) => key in values).map((key) => [key, values[key]])),
      set: async (items) => Object.assign(values, items),
    };
    let handler;
    const storage = { session, onChanged: { addListener() {} } };
    installFirefoxSession({
      storage, runtime: { id: "test", getURL: () => "moz-extension://test/",
        onMessage: { addListener(listener) { handler = listener; } } },
    });
    const send = (tab, request) => new Promise((resolve) => {
      const sender = { id: "test", url: "https://example.test/", tab };
      handler({ type: "browserToolbox.sessionAccess", ...request }, sender, resolve);
    });
    assert.isTrue(storage.session === session);
    const keys = [normal, privateKey, token, "mapKeyRegistry"];
    assert.equal({ [normal]: [], mapKeyRegistry: {} }, await send({ incognito: false }, { action: "get", keys }));
    assert.equal({ [normal]: [], [privateKey]: ["无痕查询"], mapKeyRegistry: {} },
      await send({ incognito: true }, { action: "get", keys }));
    await send({ incognito: false }, { action: "set", items: { [normal]: ["普通查询"] } });
    assert.equal(["普通查询", "无痕查询"], values[privateKey]);
    await send({ incognito: false }, { action: "set", items: { [privateKey]: [] } });
    assert.equal(["普通查询", "无痕查询"], values[privateKey]);
    await send({ incognito: true }, { action: "set", items: { [privateKey]: ["私密"] } });
    assert.equal(["普通查询"], values[normal]);
  });

  should("升级清理旧会话时保留设置、备份和自定义指针", async () => {
    const token = "browserToolboxToolInput:" + "a".repeat(32);
    const keys = ["browserToolboxSettings", "browserToolboxCursor-12345678", "browserToolboxBackup", "tabRecency",
      "findModeRawQueryListIncognito", "browserToolboxSessionOverrides", token];
    let removed;
    await clearLegacyFirefoxSession({
      get: async () => Object.fromEntries(keys.map((key) => [key, true])),
      remove: async (names) => { removed = names; },
    });
    assert.equal(keys.slice(3), removed);
  });
});
