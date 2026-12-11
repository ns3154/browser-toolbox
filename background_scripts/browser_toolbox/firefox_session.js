// SPDX-License-Identifier: GPL-3.0-or-later
// Firefox 的网页脚本无法直接读取后台会话区，只共享键盘运行所需的字段。
const sharedKeys = new Set([
  "mapKeyRegistry", "normalModeKeyStateMapping", "passNextKeyKeys", "useVimLikeEscape",
  "vimiumCSSInChromeStorage", "vimiumSecret", "findModeRawQueryList", "findModeRawQueryListIncognito",
  "browserToolboxSessionOverrides",
]);
const privateHistory = "findModeRawQueryListIncognito";
const normalHistory = "findModeRawQueryList";

export function installFirefoxSession(api) {
  const { runtime, storage } = api;
  const isFirefox = runtime.getURL("").startsWith("moz-extension:");
  if (!isFirefox) return;
  function notify(changes) {
    const keys = Object.keys(changes).filter((key) => sharedKeys.has(key));
    if (!keys.length) return;
    // 只通知字段名，由各文档按自身权限重新读取。无痕搜索词不进入普通标签。
    void api.tabs.query({}).then((tabs) => Promise.allSettled(tabs.map((tab) => {
      const visible = keys.filter((key) => key !== privateHistory || tab.incognito);
      if (visible.length) return api.tabs.sendMessage(tab.id, { type: "browserToolbox.sessionChanged", keys: visible });
    }))).catch(() => {});
  }
  storage.onChanged.addListener((changes, area) => {
    if (area === "session") notify(changes);
  });
  runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== "browserToolbox.sessionAccess") return false;
    if (sender.id !== runtime.id || !sender.tab || sender.url?.startsWith(runtime.getURL(""))) return false;
    const run = async () => {
      if (message.action === "get" && Array.isArray(message.keys)) {
        return storage.session.get(message.keys.filter((key) =>
          sharedKeys.has(key) && (key !== privateHistory || sender.tab.incognito)));
      }
      const key = sender.tab.incognito ? privateHistory : normalHistory;
      const queries = message.items?.[key];
      if (message.action !== "set" || !Array.isArray(queries) || queries.length > 51 ||
        !queries.every((query) => typeof query === "string")) return {};
      await storage.session.set({ [key]: queries });
      if (key === normalHistory && queries.length) {
        const saved = (await storage.session.get(privateHistory))[privateHistory];
        if (saved) await storage.session.set({ [privateHistory]: [queries[0], ...saved.filter((q) => q !== queries[0])].slice(0, 51) });
      }
      return {};
    };
    run().then(reply, () => reply({}));
    return true;
  });
}

export async function clearLegacyFirefoxSession(local) {
  const keys = local.getKeys ? await local.getKeys() : Object.keys(await local.get(null));
  const legacy = keys.filter((key) => sharedKeys.has(key) || key === globalThis.BrowserToolboxStorageKeys?.legacySessionOverrides ||
    ["tabRecency", "commandToOptionsToKeys", "browserToolboxMarkSessionId", "browserToolboxRuntimeDocuments", "browserToolboxCommandRequests"].includes(key) ||
    /^browserToolboxToolInput:[a-f0-9]{32}$/.test(key));
  if (legacy.length) await local.remove(legacy);
}

// 此模块先于所有捕获 storage.session 的后台模块加载。
if (globalThis.chrome?.runtime) installFirefoxSession(chrome);
