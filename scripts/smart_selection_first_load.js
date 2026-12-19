// SPDX-License-Identifier: GPL-3.0-or-later
// 智能划词首载网络守卫：在页面恢复运行前开启 CDP 监听，一个目标只保留一套拦截。
// 只保留布尔证据，不保存带一次性令牌的完整 URL。
export async function attachFirstLoadMonitor(
  browser,
  { origin, extensionBase, blocked, serviceNetwork },
) {
  if (!browser || !origin || !extensionBase || !Array.isArray(blocked) || !serviceNetwork) {
    throw new Error("首载网络监控缺少浏览器、来源、扩展地址或外部请求记录。");
  }
  const session = await browser.target().createCDPSession();
  const connection = session.connection();
  const targets = new Map();
  const errors = [];
  const isAllowed = (url) =>
    url.startsWith(`${origin}/`) || url.startsWith(`${extensionBase}/`) ||
    url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank";
  const isWorkbenchIndex = (url) =>
    url.startsWith(`${extensionBase}/pages/tools/index.js`);

  session.on("Target.attachedToTarget", async ({ targetInfo, sessionId }) => {
    const child = connection.session(sessionId);
    if (!child) {
      errors.push(new Error(`首载监控缺少 ${targetInfo.type} 的 CDP 会话。`));
      return;
    }
    if (targetInfo.type !== "page") {
      try {
        await child.send("Runtime.runIfWaitingForDebugger");
      } catch (error) {
        errors.push(new Error(`非页面目标恢复失败：${error.message}`));
      }
      return;
    }
    const state = { ready: false, waiters: new Set(), readyWaiters: new Set() };
    targets.set(targetInfo.targetId, state);
    child.on("Network.requestWillBeSent", ({ request }) => {
      if (isWorkbenchIndex(request.url)) {
        state.indexSeen = true;
        for (const waiter of [...state.waiters]) waiter();
      }
    });
    child.on("Fetch.requestPaused", ({ requestId, request }) => {
      const url = request.url;
      const allowed = isAllowed(url);
      if (!allowed) blocked.push(true);
      const command = allowed ? "Fetch.continueRequest" : "Fetch.failRequest";
      const params = allowed ? { requestId } : { requestId, errorReason: "BlockedByClient" };
      child.send(command, params).catch((error) => {
        errors.push(new Error(`首载请求处理失败：${error.message}`));
      });
    });
    try {
      await Promise.all([
        child.send("Network.enable"),
        child.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }),
      ]);
      state.ready = true;
      for (const waiter of [...state.readyWaiters]) waiter();
      await child.send("Runtime.runIfWaitingForDebugger");
    } catch (error) {
      errors.push(new Error(`页面首载监听安装失败：${error.message}`));
    }
  });

  await session.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "page" }],
  });

  const checkErrors = () => {
    if (errors.length) throw errors[0];
  };
  const waitUntilReady = async (target, timeout = 15000) => {
    checkErrors();
    const state = targets.get(target._targetId);
    if (!state) throw new Error("页面未经过首载网络守卫。");
    if (state.ready) return state;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.readyWaiters.delete(check);
        reject(new Error("页面首载网络守卫就绪超时"));
      }, timeout);
      const check = () => {
        clearTimeout(timer);
        state.readyWaiters.delete(check);
        resolve();
      };
      state.readyWaiters.add(check);
    });
    checkErrors();
    return state;
  };

  return {
    async observe(target) {
      await waitUntilReady(target);
      const page = await target.page();
      if (!page) throw new Error("无法获取页面对象。");
      return page;
    },
    async waitForResource(target, timeout = 15000) {
      checkErrors();
      const state = await waitUntilReady(target, timeout);
      if (state.indexSeen) return true;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          state.waiters.delete(check);
          reject(new Error("工作台首载未捕获到 index.js 特征资源"));
        }, timeout);
        const check = () => {
          clearTimeout(timer);
          state.waiters.delete(check);
          resolve();
        };
        state.waiters.add(check);
      });
      checkErrors();
      return true;
    },
    checkErrors,
  };
}
