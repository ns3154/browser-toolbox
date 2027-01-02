// SPDX-License-Identifier: GPL-3.0-or-later
import { forget, fromPage, remember, uid } from "./tool_page_source_authority.js";
import {
  check,
  dimensions,
  error,
  frame,
  MAX_JSON,
  MAX_PNG,
  parse,
  Parts,
  record,
  table,
} from "../../../pages/tools/studio/shared/page/wire.js";

export class ExportBridge {
  constructor(service) {
    this.service = service;
    // create 回调前不知道标签 ID，只按 ID 暂记导航状态，不保留其他地址或页面内容。
    // 回调前后沿用同一状态。失效不可逆，第二次提交即使地址相同也拒绝。
    const { api, incoming } = service;
    this.openings = new Set();
    const observe = (id, accept) => {
      const item = incoming.get(id);
      if (item && !accept(item, item.url)) forget(incoming, id);
      for (const opening of this.openings) {
        const states = opening.states;
        if (!states.has(id) && states.size >= 64) {
          opening.overflow = true;
          continue;
        }
        const state = states.get(id);
        if (state === null) continue;
        const current = state || {};
        states.set(id, accept(current, opening.url) ? current : null);
      }
    };
    const invalidate = (id) => observe(id, () => false);
    api.webNavigation.onBeforeNavigate?.addListener((d) => {
      if (d.frameId !== 0) return;
      // 源页刚开始导航就撤销未交付内容，不能等下一文档提交后才处理。
      for (const [id, g] of service.grants) if (g.ref.tabId === d.tabId) forget(service.grants, id);
      observe(d.tabId, (state, url) => {
        if (state.started || state.documentId || state.loaded || d.url !== url) return false;
        state.started = true;
        return true;
      });
    });
    api.webNavigation.onCommitted?.addListener((d) => {
      if (d.frameId !== 0) return;
      observe(d.tabId, (state, url) => {
        if (
          state.documentId || state.loaded || d.url !== url || typeof d.documentId !== "string" ||
          !d.documentId || d.documentLifecycle && d.documentLifecycle !== "active" ||
          d.transitionType === "reload" || d.transitionQualifiers?.includes("forward_back")
        ) return false;
        state.documentId = d.documentId;
        return true;
      });
    });
    for (
      const event of ["onHistoryStateUpdated", "onReferenceFragmentUpdated", "onErrorOccurred"]
    ) {
      api.webNavigation[event]?.addListener((d) => {
        if (d.frameId === 0) invalidate(d.tabId);
      });
    }
    api.tabs.onDetached?.addListener(invalidate);
    api.tabs.onRemoved?.addListener(invalidate);
    api.tabs.onReplaced?.addListener((next, prev) => {
      invalidate(prev);
      invalidate(next);
    });
    api.tabs.onUpdated?.addListener((id, diff) => {
      observe(id, (state, url) => {
        if (
          diff.discarded || diff.frozen || diff.hidden || "splitViewId" in diff ||
          "url" in diff && diff.url !== url
        ) return false;
        if (diff.status === "loading") {
          if (state.loaded || state.loading) return false;
          state.loading = true;
        }
        if (diff.status === "complete") state.loaded = true;
        return true;
      });
    });
    api.tabs.onActivated?.addListener(({ windowId, tabId }) => {
      for (const g of service.grants.values()) {
        if (g.ref.windowId === windowId && g.ref.tabId !== tabId) g.permit = null;
      }
      for (const [id, item] of incoming) {
        if (item.windowId === windowId && tabId !== id) forget(incoming, id);
      }
    });
    api.windows.onFocusChanged?.addListener((windowId) => {
      for (const g of service.grants.values()) {
        if (g.ref.windowId !== windowId) g.permit = null;
      }
      for (const [id, item] of incoming) if (item.windowId !== windowId) forget(incoming, id);
    });
  }
  dispose(g) {
    const { job, pull, reserved, close } = g;
    g.ready = false;
    g.waiting?.();
    g.waiting = g.permit = null;
    g.ref = null;
    g.job =
      g.parts =
      g.nonce =
      g.value =
      g.pull =
      g.reserved =
      g.port =
      g.close =
        null;
    this.openings.delete(job?.opening);
    job?.close();
    pull?.reject(error("TRANSFER_EXPIRED"));
    reserved?.abort("TRANSFER_EXPIRED");
    for (const [id, item] of this.service.candidates) {
      if (item.grant === g.id) forget(this.service.candidates, id);
    }
    for (const [id, item] of this.service.incoming) {
      if (item.grantId === g.id) forget(this.service.incoming, id);
    }
    close?.();
  }
  grant(action, ref) {
    check(
      ["tables", "images"].includes(action) && ref.documentId &&
        Number.isSafeInteger(ref.tabId) && Number.isSafeInteger(ref.windowId) && ref.url,
    );
    const id = uid();
    const toolId = Object.keys(fromPage).find((k) => fromPage[k] === action);
    if (!this.service.enabled(toolId)) return null;
    const g = { id, action, ref, toolId };
    g.dispose = () => this.dispose(g);
    remember(this.service.grants, id, g);
    return id;
  }
  find(action, ref) {
    for (const g of this.service.grants.values()) {
      if (
        g.ready && !g.reserved && !g.pull && !g.job && g.action === action &&
        g.expires > Date.now() &&
        ["tabId", "windowId", "documentId", "url"].every((k) => ref[k] === g.ref[k])
      ) return g.id;
    }
    return null;
  }
  get(id) {
    const g = this.service.grants.get(id);
    if (g && (g.expires <= Date.now() || !this.service.enabled(g.toolId))) {
      forget(this.service.grants, id);
      throw error(g.expires <= Date.now() ? "TRANSFER_EXPIRED" : "TOOLS_DISABLED");
    }
    check(g, "TRANSFER_EXPIRED");
    return g;
  }
  async register(port, m, signal, close) {
    const s = this.service, sender = port.sender;
    check(record(m, ["op", "action", "grant"]));
    const g = this.get(m.grant), ref = g.ref;
    check(
      !g.port && g.action === m.action && sender.id === s.api.runtime.id && sender.frameId === 0 &&
        sender.tab?.id === ref.tabId && sender.tab.windowId === ref.windowId &&
        sender.tab.incognito === false &&
        sender.documentId === ref.documentId && sender.url === ref.url &&
        (!sender.documentLifecycle || sender.documentLifecycle === "active"),
      "RESTRICTED_PAGE",
    );
    g.port = port;
    g.close = close;
    const stop = () => forget(s.grants, g.id);
    signal.addEventListener("abort", stop, { once: true });
    const bound = await s.bind({ ...ref, incognito: false });
    this.get(g.id);
    signal.throwIfAborted();
    g.ref = bound;
    await s.verifyPage(g.ref, true, true);
    this.get(g.id);
    signal.throwIfAborted();
    let busy = false;
    const receive = async (message) => {
      try {
        check(!busy);
        busy = true;
        await this.step(g, frame(message));
      } catch (e) {
        try {
          if (!signal.aborted) {
            port.postMessage({
              type: "error",
              code: typeof e.code === "string" ? e.code : "SOURCE_CHANGED",
            });
          }
        } finally {
          stop();
        }
      } finally {
        busy = false;
      }
    };
    port.onMessage.addListener(receive);
    signal.addEventListener("abort", () => port.onMessage.removeListener(receive), { once: true });
    g.ready = true;
    g.route = 0;
    port.postMessage({ type: "ready", route: g.route });
  }
  release(g, job) {
    if (g?.reserved !== job) return;
    g.reserved = g.permit = null;
    g.waiting?.();
    // 领取结束即换代。途中迟到的预检不能退化为原页独立发送。
    if (g.route != null) {
      try {
        g.port.postMessage({ type: "route", route: ++g.route });
      } catch {
        forget(this.service.grants, g.id);
      }
    }
  }
  async prepare(g, m) {
    const { reserved, port } = g;
    const { request, version } = m;
    check(
      g.ready && port && !g.job && !g.waiting &&
        Number.isSafeInteger(request) && request > 0 && Number.isSafeInteger(version) &&
        version >= 0,
    );
    g.permit = null;
    const current = () => {
      this.get(g.id);
      check(g.route === m.route && g.reserved === reserved && !g.job, "SOURCE_CHANGED");
      reserved?.check();
    };
    try {
      current();
      if (reserved && !g.pull) {
        // 只查同一原页会话的授权位。用户尚未确认时拒绝，不把旧点击留到下一次确认。
        check(await reserved.confirmed(), "CANCELLED");
        current();
        if (!g.pull) {
          try {
            await new Promise((resolve) => g.waiting = resolve);
          } finally {
            g.waiting = null;
          }
        }
        current();
        check(g.pull);
      }
      const pull = g.pull;
      await this.service.verifyPage(g.ref);
      current();
      await pull?.verify();
      current();
      check(g.pull === pull);
      const permit = uid();
      g.permit = { permit, version, reserved, pull, expires: Date.now() + 10000 };
      port.postMessage({ type: "prepared", request, permit });
    } catch {
      if (g.ready) port.postMessage({ type: "refused", request });
    }
  }
  async pull(id, job, verify, stage) {
    const g = this.get(id);
    check(g.ready && !g.job && !g.pull && (!g.reserved || g.reserved === job), "NO_EXTRACTION");
    const abort = () => g.pull?.reject(job.signal.reason);
    const poll = setInterval(async () => {
      try {
        this.get(id);
        await verify();
      } catch (e) {
        job.abort(e.code || "SOURCE_CHANGED");
      }
    }, 1000);
    try {
      job.check();
      return await new Promise((resolve, reject) => {
        g.pull = { resolve, reject, verify, stage };
        g.waiting?.();
        job.signal.addEventListener("abort", abort, { once: true });
      });
    } finally {
      clearInterval(poll);
      job.signal.removeEventListener("abort", abort);
      if (job.signal.aborted && g.job) forget(this.service.grants, id);
      g.pull = null;
    }
  }
  async step(g, m) {
    const s = this.service, { ref, port } = g;
    this.get(g.id);
    if (m.type === "prepare") return await this.prepare(g, m);
    if (m.type === "withdraw") {
      if (g.permit && g.permit.permit === m.permit) {
        const { pull } = g.permit;
        g.permit = null;
        if (pull && g.pull === pull) pull.reject(error("SOURCE_CHANGED"));
      }
      return;
    }
    if (m.type === "start") {
      const ticket = g.permit;
      g.permit = null;
      check(
        g.ready && port && ticket && ticket.permit === m.permit &&
          ticket.version === m.version && ticket.expires > Date.now() &&
          ticket.reserved === g.reserved && ticket.pull === g.pull,
        "TRANSFER_EXPIRED",
      );
      check(!g.job && (!g.reserved || g.pull) && Number.isSafeInteger(m.version) && m.version >= 0);
      g.job = s.job(null, ref, ref.tabId);
      g.job.signal.addEventListener("abort", () => forget(s.grants, g.id), { once: true });
      g.version = m.version;
      g.parts = new Parts(m.size, m.total, g.action === "tables" ? MAX_JSON : MAX_PNG);
    } else if (m.type === "part") {
      check(g.parts && !g.nonce);
      g.parts.add(m);
    } else {
      check(
        m.type === "verified" && g.nonce && m.nonce === g.nonce && m.version === g.version,
      );
    }
    const verify = async () => {
      this.get(g.id);
      g.job.check();
      await s.verifyPage(ref);
      await g.pull?.verify();
      this.get(g.id);
      g.job.check();
    };
    await verify();
    if (g.parts.next < g.parts.total) {
      port.postMessage({ type: "next", seq: g.parts.next });
      return;
    }
    if (!g.nonce) {
      const bytes = g.parts.finish();
      if (g.action === "tables") g.value = table(parse(bytes));
      else {
        dimensions(bytes);
        g.value = { bytes };
      }
      // 同页先暂存，独立发送在版本挑战和来源复验均通过后才建页。
      if (g.pull) await g.pull.stage?.(g.value);
      await verify();
      g.nonce = uid();
      port.postMessage({ type: "challenge", nonce: g.nonce, version: g.version });
      return;
    }
    await verify();
    this.get(g.id);
    if (g.pull) {
      port.postMessage({ type: "done" });
      g.pull.resolve(g.value);
    } else {
      const { toolId, job } = g;
      const url = s.api.runtime.getURL("pages/tools/index.html?tool=" + toolId + "&source=page");
      const opening = job.opening = { url, states: new Map() };
      this.openings.add(opening);
      try {
        const tab = await s.api.tabs.create({ active: true, windowId: ref.windowId, url });
        this.get(g.id);
        job.check();
        check(
          Number.isSafeInteger(tab.id) && tab.id >= 0 && tab.id !== ref.tabId &&
            tab.windowId === ref.windowId && tab.incognito === false && tab.active === true &&
            (opening.activated == null || opening.activated === tab.id) &&
            (!tab.pendingUrl || tab.pendingUrl === url) &&
            (!tab.url || tab.url === url) &&
            !opening.overflow && opening.states.get(tab.id) !== null && !s.isPaused(tab.id),
          "SOURCE_CHANGED",
        );
        s.settings({ id: ref.tabId, url: ref.url });
        const item = {
          ...opening.states.get(tab.id),
          url,
          toolId,
          windowId: ref.windowId,
          value: g.value,
          grantId: g.id,
          dispose() {
            this.value = null;
            this.controller?.abort();
          },
        };
        remember(s.incoming, tab.id, item, 4);
        try {
          port.postMessage({ type: "done" });
        } catch (e) {
          forget(s.incoming, tab.id);
          throw e;
        }
      } finally {
        this.openings.delete(opening);
        job.opening = null;
      }
    }
    g.job.close();
    g.job =
      g.parts =
      g.nonce =
      g.value =
        null;
  }
  async receive(sender, toolId, signal, stage, finish) {
    const s = this.service, id = sender.tab.id;
    const pending = s.incoming.get(id);
    if (!pending) {
      await s.owner(sender, toolId);
      return null;
    }
    check(!pending.claimed, "TRANSFER_EXPIRED");
    pending.claimed = true;
    const cancel = () => {
      if (s.incoming.get(id) === pending) forget(s.incoming, id);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      check(
        pending.documentId && pending.documentId === sender.documentId &&
          pending.toolId === toolId &&
          sender.url === pending.url && sender.tab.windowId === pending.windowId,
        "SOURCE_CHANGED",
      );
      const verify = async (complete) => {
        const grant = this.get(pending.grantId);
        const { ref } = grant;
        const [tab] = await Promise.all([s.owner(sender, toolId), s.verifyPage(ref, false)]);
        signal?.throwIfAborted();
        check(
          tab.url === pending.url && !s.isPaused(id) && this.get(grant.id) === grant &&
            s.incoming.get(id) === pending && pending.expires > Date.now(),
          "SOURCE_CHANGED",
        );
        s.settings({ id: ref.tabId, url: ref.url });
        complete?.();
      };
      await verify();
      if (!stage) return pending.value;
      // 接收端只暂存分片，最后一次确认文档、授权、时效后才能发结束帧。
      pending.controller = new AbortController();
      await stage(pending.value, pending.controller.signal);
      await verify(finish);
    } finally {
      signal?.removeEventListener("abort", cancel);
      cancel();
      pending.value = null;
    }
  }
}
