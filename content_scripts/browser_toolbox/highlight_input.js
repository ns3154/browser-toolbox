// SPDX-License-Identifier: GPL-3.0-or-later
// 隔离关键词的按键、粘贴和输入法事件。外层文档不挂载可编辑控件，正文只走已授权的私有端口。
(function () {
  if (globalThis.BrowserToolboxHighlightInput) return;
  function create({ input, label, hint, close, signal }) {
    const doc = input.ownerDocument;
    const node = doc.createElement("iframe");
    node.id = input.id;
    node.title = label.textContent;
    node.referrerPolicy = "no-referrer";
    const runtime = globalThis.BrowserToolboxRuntimeHostInstance;
    if (!runtime?.context?.documentId || runtime.context.incognito !== false) {
      throw new Error("UI_NOT_AUTHORIZED");
    }
    const identity = {
      documentId: runtime.context.documentId,
      runtimeEpoch: runtime.runtimeEpoch,
      incognito: false,
    };
    const componentId = globalThis.BrowserToolboxUIAuthorization.componentId();
    const send = (action, data) =>
      chrome.runtime.sendMessage(
        BrowserToolboxMessageProtocol.envelope("ui", action, data, identity),
      );
    const { port1, port2 } = new MessageChannel();
    const media = matchMedia("(prefers-color-scheme: dark)");
    let opened = false, requested = false, revision = 0;
    const post = (message) => {
      if (!signal.aborted) port1.postMessage(message);
    };
    const focus = () => {
      if (!opened || signal.aborted) return;
      node.focus({ preventScroll: true });
      post({ name: "focus" });
    };
    const palette = () => {
      const shell = node.closest(".bt-shell");
      if (!shell || signal.aborted) return;
      const get = (key) => shell.style.getPropertyValue("--bt-" + key);
      post({
        name: "palette",
        scheme: shell.style.colorScheme,
        colors: {
          surface: get("surface-card"),
          text: get("text"),
          border: get("border"),
          accent: get("accent"),
          danger: get("danger"),
        },
      });
    };
    const release = () => {
      try {
        send("release", { componentId }).catch(() => {});
      } catch (_) { /* 扩展已卸载，浏览器会释放失效文档。 */ }
    };
    signal.addEventListener("abort", () => {
      opened = false;
      port1.onmessage = null;
      port1.close();
      port2.close();
      node.remove();
      if (requested) release();
    }, { once: true });
    label.addEventListener("click", focus, { signal });
    media.addEventListener("change", palette, { signal });

    function connect() {
      return new Promise((resolve, reject) => {
        if (signal.aborted) return resolve();
        let grant, loaded = false, attested = false;
        const current = () =>
          !signal.aborted && node.isConnected && !doc.hidden &&
          globalThis.BrowserToolboxRuntimeHostInstance === runtime &&
          !runtime.disposed && !runtime.suspended && !runtime.maintenancePaused &&
          runtime.context?.documentId === identity.documentId &&
          runtime.context.incognito === identity.incognito &&
          runtime.runtimeEpoch === identity.runtimeEpoch;
        const fail = () => {
          if (signal.aborted) return;
          clearTimeout(timeout);
          if (!opened) reject(new Error("UI_NOT_AUTHORIZED"));
          close();
        };
        // 登记、授权与输入页握手共用一次倒计时。取消时先让外壳退出，不等待后台回执。
        const timeout = setTimeout(fail, 6000);
        signal.addEventListener("abort", () => {
          clearTimeout(timeout);
          resolve();
        }, { once: true });
        port1.onmessage = async ({ data }) => {
          if (signal.aborted || !grant || !node.isConnected) return;
          if (!opened && !current()) return fail();
          if (data?.name === "uiAuthorizationProof" && !attested) {
            const proof = data.proof;
            if (proof?.grantId !== grant.grantId || proof?.componentId !== componentId) {
              return fail();
            }
            let response;
            try {
              response = await send("attest", proof);
            } catch (_) {
              return fail();
            }
            if (!response?.ok || !current()) return fail();
            attested = true;
            post({ name: "uiAuthorizationComplete", proofId: proof.proofId, ok: true });
          } else if (attested && data?.name === "uiComponentIsReady" && !opened) {
            post({
              name: "mount",
              label: label.textContent,
              hint: hint.textContent,
              language: node.closest("[lang]")?.lang || "en",
              limit: input.maxLength,
            });
            palette();
          } else if (attested && data?.name === "mounted" && !opened) {
            opened = true;
            clearTimeout(timeout);
            // 由外壳统一判断用户等待期间有没有改选其他焦点。
            resolve({ focus });
          } else if (opened && data?.name === "changed" && data.revision === revision) {
            if (typeof data.value !== "string" || data.value.length > input.maxLength) {
              return fail();
            }
            input.value = data.value;
            input.dispatchEvent(new Event("input"));
          } else if (opened && data?.name === "dismiss") {
            close();
          }
        };
        async function start() {
          if (!current()) return fail();
          const origin = chrome.runtime.getURL("");
          if (origin.startsWith("moz-extension:")) {
            // Firefox 的旧兼容桥未登记文档。只为本次输入框补登记，不改变键盘的初始化路径。
            const { documentId, runtimeEpoch } = identity;
            if (
              typeof documentId !== "string" || !Number.isSafeInteger(runtimeEpoch) ||
              runtimeEpoch < 1
            ) {
              return fail();
            }
            const result = await chrome.runtime.sendMessage(
              BrowserToolboxMessageProtocol.envelope("lifecycle", "register", { runtimeEpoch }),
            );
            const session = result?.session;
            if (
              !current() || result?.ok !== true || session?.documentId !== documentId ||
              session.runtimeEpoch !== runtimeEpoch || session.incognito !== identity.incognito ||
              session.frameId !== 0 || session.role !== "content"
            ) return fail();
          }
          requested = true;
          const result = await send("authorize", { component: "highlightInput", componentId });
          if (signal.aborted) {
            // 先前的释放可能早于后台创建授权。迟到的成功回执必须再次回收。
            if (result?.ok) release();
            return;
          }
          grant = result?.grant;
          if (
            !current() || !result?.ok || grant?.componentId !== componentId ||
            grant.ownerOrigin !== location.origin
          ) return fail();
          // 只向指定扩展来源转交一次，后续导航作废，无权降级为网页输入。
          node.addEventListener("load", () => {
            if (loaded || !current()) return fail();
            loaded = true;
            try {
              node.contentWindow.postMessage(grant, origin, [port2]);
            } catch (_) {
              fail();
            }
          }, { signal });
          node.src = chrome.runtime.getURL("pages/highlight_input.html");
        }
        start().catch(fail);
      });
    }
    return {
      node,
      connect,
      focus,
      clear: () => post({ name: "clear", revision: ++revision }),
      invalid: (invalid) => post({ name: "invalid", invalid }),
    };
  }
  globalThis.BrowserToolboxHighlightInput = Object.freeze({ create });
})();
