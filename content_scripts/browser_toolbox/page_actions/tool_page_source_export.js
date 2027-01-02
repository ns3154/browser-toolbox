// SPDX-License-Identifier: GPL-3.0-or-later
(function () {
  if (globalThis.BrowserToolboxPageSourceExport) return;
  const pending = new Map(), panels = new Map();
  const fail = (code) => Object.assign(new Error(code), { code });
  const chunk = 180 * 1024;
  function bind(action, grant) {
    if (!["tables", "images"].includes(action) || typeof grant !== "string" || !grant) return false;
    pending.set(action, grant);
    return true;
  }
  function register(action, { signal, button }) {
    const grant = pending.get(action);
    pending.delete(action);
    if (!grant || signal.aborted || !button) return false;
    panels.get(action)?.close();
    const port = chrome.runtime.connect({ name: "BrowserToolbox.toolPageSource.v1" });
    const panel = {
      port,
      button,
      signal,
      ready: false,
      clicked: 0,
      serial: 0,
      close() {
        if (panels.get(action) !== panel) return;
        panels.delete(action);
        // 端口关闭时同步清除就绪标记，防止后续读取误判为可导出。
        delete button.dataset.exportReady;
        panel.pending?.reject(fail("TRANSFER_EXPIRED"));
        panel.ticket = null;
        panel.job?.reject(fail("TRANSFER_EXPIRED"));
        port.disconnect();
      },
    };
    panels.set(action, panel);
    signal.addEventListener("abort", panel.close, { once: true });
    button.addEventListener("click", (e) => {
      if (
        !panel.pending && !panel.job && e.isTrusted && !e.defaultPrevented && !document.hidden &&
        !button.disabled
      ) {
        panel.ticket = null;
        panel.clicked = Date.now() + 10000;
      }
    }, { capture: true, signal });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) return;
      panel.clicked = 0;
      panel.ticket = null;
      panel.pending?.reject(fail("SOURCE_CHANGED"));
    }, { signal });
    port.onDisconnect.addListener(panel.close);
    port.onMessage.addListener((m) => {
      if (m.type === "ready") {
        if (panel.ready) return;
        panel.ready = true;
        panel.route = m.route;
        // 后台完成注册校验后才对外标记就绪，避免调用方提前切页触发 SOURCE_CHANGED。
        button.dataset.exportReady = "true";
        panel.pending?.start();
        return;
      }
      if (m.type === "route") {
        panel.key = m.key;
        panel.route = m.route;
        panel.ticket = null;
        panel.clicked = 0;
        panel.pending?.reject(fail("CANCELLED"));
        return;
      }
      if (m.type === "prepared" || m.type === "refused") {
        const pending = panel.pending;
        if (pending && pending.request === m.request) {
          if (m.type === "prepared" && typeof m.permit === "string" && m.permit) {
            pending.resolve(m.permit);
          } else pending.reject(fail("CANCELLED"));
        }
        return;
      }
      const job = panel.job;
      if (!job) return;
      try {
        if (m.type === "error") throw fail(m.code);
        if (m.type === "done") {
          job.resolve({ ok: true });
          return;
        }
        job.check();
        if (m.type === "next" && m.seq === job.next && job.next * chunk < job.bytes.length) {
          const offset = job.next * chunk;
          let raw = "";
          for (let i = offset; i < Math.min(offset + chunk, job.bytes.length); i += 8192) {
            raw += String.fromCharCode(
              ...job.bytes.subarray(i, Math.min(i + 8192, offset + chunk)),
            );
          }
          port.postMessage({ type: "part", seq: job.next++, data: btoa(raw) });
        } else if (m.type === "challenge" && m.version === job.version) {
          port.postMessage({ type: "verified", nonce: m.nonce, version: job.version });
        } else throw fail("SOURCE_CHANGED");
      } catch (e) {
        job.reject(e);
        panel.close();
      }
    });
    try {
      port.postMessage({ op: "register", action, grant });
    } catch {
      panel.close();
      return false;
    }
    return true;
  }
  async function prepare(action, version) {
    const panel = panels.get(action);
    if (
      !panel || panel.job || panel.pending || !(panel.clicked > Date.now()) ||
      document.hidden || !panel.button.isConnected || panel.signal.aborted
    ) {
      throw fail("TRANSFER_EXPIRED");
    }
    const expires = panel.clicked, request = ++panel.serial;
    panel.clicked = 0;
    const { route, key } = panel;
    let timer;
    try {
      // 按点击当时的原页确认状态裁决，不能拿后续确认补签先前点击。
      if (key) {
        const status = await globalThis.BrowserToolboxPageSourceSession?.("status", { key });
        if (
          !status?.ok || !status.value?.authorized || panel.route !== route ||
          panels.get(action) !== panel
        ) throw fail("CANCELLED");
      }
      // 先消耗可信点击。端口未就绪时只保留请求号、版本与原来的点击期限。
      const permit = await new Promise((resolve, reject) => {
        const start = () => {
          try {
            if (Date.now() >= expires || document.hidden) throw fail("TRANSFER_EXPIRED");
            panel.port.postMessage({ type: "prepare", version, request, route: panel.route });
          } catch (e) {
            reject(e);
          }
        };
        panel.pending = { request, start, resolve, reject };
        timer = setTimeout(() => reject(fail("TRANSFER_EXPIRED")), expires - Date.now());
        if (panel.ready) start();
      });
      if (
        panels.get(action) !== panel || document.hidden || expires <= Date.now() ||
        !panel.button.isConnected || panel.signal.aborted
      ) throw fail("SOURCE_CHANGED");
      panel.ticket = { permit, version, expires };
      return permit;
    } finally {
      clearTimeout(timer);
      panel.pending = null;
    }
  }
  function withdraw(action, permit) {
    const panel = panels.get(action);
    if (!permit || !panel || panel.job) return;
    if (panel.ticket?.permit === permit) panel.ticket = null;
    try {
      panel.port.postMessage({ type: "withdraw", permit });
    } catch {
      panel.close();
    }
  }
  async function send(action, input, { signal, valid, version, permit }) {
    const panel = panels.get(action);
    if (!panel?.ready || panel.job || panel.pending) throw fail("TRANSFER_EXPIRED");
    const ticket = panel.ticket;
    panel.ticket = null;
    if (permit || panel.route != null) {
      if (
        !permit || ticket?.permit !== permit || ticket.version !== version ||
        ticket.expires <= Date.now()
      ) throw fail("TRANSFER_EXPIRED");
    } else if (!(panel.clicked > Date.now())) throw fail("TRANSFER_EXPIRED");
    panel.clicked = 0;
    const check = () => {
      if (
        signal.aborted || document.hidden || !panel.button.isConnected || panel.signal.aborted ||
        !Number.isSafeInteger(version) || version < 0 || valid() !== true
      ) throw fail("SOURCE_CHANGED");
    };
    check();
    const bytes = action === "tables" ? new TextEncoder().encode(JSON.stringify(input)) : input;
    if (
      !(bytes instanceof Uint8Array) || !bytes.length ||
      bytes.length > (action === "tables" ? 10 : 32) * 1048576
    ) {
      throw fail("LIMIT_EXCEEDED");
    }
    // 同一信号会合并相同监听器。独立回调只负责本次发送，结束后保留面板撤权监听。
    const stopSending = () => panel.close();
    signal.addEventListener("abort", stopSending, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        panel.job = { resolve, reject, bytes, version, next: 0, check };
        panel.port.postMessage({
          type: "start",
          permit,
          version,
          size: bytes.length,
          total: Math.ceil(bytes.length / chunk),
        });
      });
    } catch (error) {
      // 后台重启时 postMessage 可能先于断开通知失败，不再复用该端口。
      panel.close();
      throw error;
    } finally {
      signal.removeEventListener("abort", stopSending);
      panel.job = null;
    }
  }
  globalThis.BrowserToolboxPageSourceExport = Object.freeze({
    bind,
    register,
    prepare,
    withdraw,
    send,
  });
})();
