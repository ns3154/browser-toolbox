// SPDX-License-Identifier: GPL-3.0-or-later
import { LIMITS } from "../../../pages/tools/studio/shared/limits.js";
import {
  allowed,
  check,
  decodePart,
  integer,
  PORT_NAME,
  safeCode,
  validateFrame,
  write,
} from "../../../pages/tools/studio/shared/handoff/protocol.js";

const id = () => crypto.randomUUID();
const deny = "PERMISSION_DENIED";
const unknown = "RECEIPT_UNKNOWN";

export class ToolHandoff {
  constructor({ api, repository, authority, isPaused }) {
    Object.assign(this, { api, repository, authority, isPaused });
    this.peers = new Map();
    this.receipts = new Map();
    this.descriptions = new Map();
    this.jobs = new Map();
    // 移窗、替换或重新导航立即取消尚未提交的副本，即使随后移回原窗。
    const invalidate = (tabId) => {
      for (const peer of this.peers.values()) {
        if (peer.sender.tab.id === tabId) this.drop(peer, "SOURCE_CHANGED");
      }
    };
    api.tabs.onDetached?.addListener(invalidate);
    api.tabs.onRemoved?.addListener(invalidate);
    api.tabs.onReplaced?.addListener((_, previous) => invalidate(previous));
    api.tabs.onUpdated?.addListener((tabId, changes) => {
      if (changes.status === "loading" || changes.discarded || changes.frozen) invalidate(tabId);
    });
  }

  // 只认浏览器给出的顶层工具文档。地址中的工具名不代表当前挂载实例。
  async owner(sender) {
    const { tab, url } = sender;
    check(
      sender.id === this.api.runtime.id && sender.frameId === 0 && integer(tab?.id) &&
        integer(tab.windowId) && tab.incognito === false && typeof sender.documentId === "string" &&
        sender.documentId && (!sender.documentLifecycle || sender.documentLifecycle === "active") &&
        url?.split(/[?#]/)[0] === this.api.runtime.getURL("pages/tools/index.html"),
      deny,
    );
    const [current, win] = await Promise.all([
      this.api.tabs.get(tab.id),
      this.api.windows.get(tab.windowId),
      this.authority.active(sender),
    ]);
    check(
      current?.id === tab.id && current.windowId === tab.windowId && current.incognito === false &&
        current.url?.split(/[?#]/)[0] === url.split(/[?#]/)[0] && !current.pendingUrl &&
        !current.discarded && !current.frozen && win?.id === tab.windowId &&
        win.type === "normal" &&
        win.incognito === false,
      "SOURCE_CHANGED",
    );
  }

  async verify(sender, toolId) {
    check(globalThis.BrowserToolboxToolRegistry.isActive(toolId), deny);
    await this.repository.ensureLoaded(globalThis.BrowserToolboxCommandRegistry);
    await this.owner(sender);
    const settings = this.repository.getEffectiveSettings("");
    check(
      !this.isPaused(sender.tab.id) && settings?.tools?.enabled === true &&
        this.repository.sessionOverrides?.enabled !== false &&
        settings.effectiveModules?.enabled !== false,
      "TOOLS_DISABLED",
    );
  }

  async status(sender, toolId) {
    try {
      await this.verify(sender, toolId);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: safeCode(error.code, deny) };
    }
  }

  connect(port) {
    if (port.name !== PORT_NAME) return;
    const peer = { port, sender: port.sender, id: id(), grants: new Map() };
    let queue = Promise.resolve();
    port.onDisconnect.addListener(() => this.drop(peer));
    port.onMessage.addListener((message) => {
      queue = queue.then(async () => {
        if (peer.closed) return;
        validateFrame(message);
        await this.handle(peer, message);
      }).catch((error) => this.drop(peer, safeCode(error?.code, deny)));
    });
  }

  drop(peer, code = "DISCONNECTED") {
    if (peer.closed) return;
    peer.closed = true;
    this.peers.delete(peer.id);
    for (const job of this.jobs.values()) {
      if (job.source === peer || job.target === peer) {
        this.end(job, job.committing ? unknown : code);
      }
    }
    for (const item of this.descriptions.values()) {
      if (item.peer === peer || item.source === peer) item.finish(null);
    }
    try {
      peer.port.disconnect();
    } catch (_) { /* 已关闭。 */ }
  }

  async live(peer) {
    await this.verify(peer.sender, peer.toolId);
    check(this.peers.get(peer.id) === peer, "DISCONNECTED");
  }

  eligible(source, target, toolId) {
    return target?.receiver === true && target.toolId === toolId &&
      target.sender.tab.id !== source.sender.tab.id &&
      target.sender.tab.windowId === source.sender.tab.windowId;
  }

  describe(source, peer, slot) {
    return new Promise((resolve) => {
      const requestId = id();
      const finish = (result) => {
        clearTimeout(timer);
        this.descriptions.delete(requestId);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 3000);
      this.descriptions.set(requestId, { source, peer, finish });
      try {
        write(peer.port, { type: "describe", requestId, slot });
      } catch (_) {
        finish(null);
      }
    });
  }

  async list(source, { requestId, targetTool, slot }) {
    check(allowed(source.toolId, targetTool, undefined, slot, true), deny);
    const candidates = [...this.peers.values()].filter((p) => this.eligible(source, p, targetTool));
    check(candidates.length <= 128, "LIMIT_EXCEEDED");
    const data = await Promise.all(candidates.map(async (peer) => {
      try {
        await this.live(peer);
        const item = await this.describe(source, peer, slot);
        if (!item) return null;
        await this.live(peer);
        return { ...item, instanceId: peer.id, toolId: targetTool };
      } catch (_) {
        return null;
      }
    }));
    await this.live(source);
    const items = [];
    source.grants.clear();
    for (const { descriptionId, ...item } of data.filter(Boolean)) {
      const { instanceId, revision, selectionRevision } = item;
      items.push({ ...item, descriptionId });
      source.grants.set(instanceId, {
        descriptionId,
        revision,
        selectionRevision,
        slot,
        expires: Date.now() + LIMITS.transferMs,
      });
    }
    write(source.port, { type: "listed", requestId, items });
  }

  async offer(source, message) {
    const {
      requestId,
      targetInstance,
      targetRevision,
      targetSelectionRevision,
      summary,
      bytes,
      parts,
    } = message;
    const target = this.peers.get(targetInstance);
    const grant = source.grants.get(targetInstance);
    check(grant && grant.descriptionId === message.descriptionId, deny);
    source.grants.delete(targetInstance);
    check(
      grant.expires > Date.now() && grant.slot === summary.slot &&
        grant.revision === targetRevision && grant.selectionRevision === targetSelectionRevision &&
        summary.sourceTool === source.toolId && this.eligible(source, target, summary.targetTool),
      deny,
    );
    await Promise.all([this.live(source), this.live(target)]);
    check(
      ![...this.jobs.values()].some((j) => j.source === source || j.target === target),
      "TARGET_DIRTY",
    );
    const transferId = id();
    const job = {
      source,
      target,
      requestId,
      transferId,
      bytes,
      parts,
      index: 0,
      phase: "approve",
      expires: Date.now() + LIMITS.transferMs,
    };
    this.jobs.set(transferId, job);
    job.timer = setTimeout(
      () => this.end(job, job.committing ? unknown : "TRANSFER_EXPIRED"),
      LIMITS.transferMs,
    );
    write(source.port, { type: "offered", requestId, transferId });
    try {
      write(target.port, {
        type: "inspect",
        descriptionId: grant.descriptionId,
        transferId,
        summary,
        bytes,
        parts,
        targetRevision,
        targetSelectionRevision,
      });
    } catch (_) {
      this.end(job, "DISCONNECTED");
    }
  }

  end(job, code) {
    const { source, target, transferId } = job;
    if (!this.jobs.delete(transferId)) return;
    clearTimeout(job.timer);
    // 回执只留文档身份、编号和结果。断线期间不保留正文或摘要。
    const receipt = {
      documentId: source.sender.documentId,
      tabId: source.sender.tab.id,
      toolId: source.toolId,
      windowId: source.sender.tab.windowId,
      expires: Date.now() + LIMITS.transferMs,
      code,
    };
    this.receipts.set(transferId, receipt);
    setTimeout(() => this.receipts.delete(transferId), LIMITS.transferMs);
    for (const peer of [source, target]) {
      if (!peer.closed) {
        try {
          write(peer.port, { type: "result", transferId, ok: code === "OK", code });
        } catch (_) { /* 提交后只允许查询。 */ }
      }
    }
  }

  async handle(peer, m) {
    const { type, requestId, transferId } = m;
    if (type === "register") {
      check(!peer.toolId && typeof m.toolId === "string");
      await this.verify(peer.sender, m.toolId);
      check(!peer.closed);
      peer.toolId = m.toolId;
      peer.receiver = m.receiver;
      this.peers.set(peer.id, peer);
      return write(peer.port, { type: "registered", instanceId: peer.id });
    }
    await this.live(peer);
    if (type === "list") {
      check(!peer.listing);
      peer.listing = true;
      this.list(peer, m).catch(() => this.drop(peer)).finally(() => peer.listing = false);
      return;
    }
    if (type === "described" || type === "unavailable") {
      const item = this.descriptions.get(requestId);
      if (!item) return;
      check(item.peer === peer && peer.receiver);
      if (type === "unavailable") return item.finish(null);
      check(
        typeof m.title === "string" && m.title.length <= 160 &&
          typeof m.dirty === "boolean",
      );
      return item.finish({
        descriptionId: requestId,
        title: m.title,
        dirty: m.dirty,
        revision: m.revision,
        selectionRevision: m.selectionRevision,
      });
    }
    if (type === "offer") {
      try {
        await this.offer(peer, m);
      } catch (error) {
        write(peer.port, { type: "rejected", requestId, code: safeCode(error.code, deny) });
      }
      return;
    }
    if (type === "query") {
      const entry = this.receipts.get(transferId);
      const code =
        entry?.documentId === peer.sender.documentId && entry.tabId === peer.sender.tab.id &&
          entry.toolId === peer.toolId && entry.windowId === peer.sender.tab.windowId &&
          entry.expires > Date.now()
          ? entry.code
          : unknown;
      return write(peer.port, { type: "receipt", requestId, ok: code === "OK", code });
    }
    const job = type === "withdraw"
      ? [...this.jobs.values()].find((j) => j.requestId === requestId && j.source === peer)
      : this.jobs.get(transferId);
    if (!job && ["withdraw", "cancel"].includes(type)) return;
    check(job && (peer === job.source || peer === job.target), deny);
    const fromSource = job.source === peer;
    const other = fromSource ? job.target : job.source;
    try {
      await this.live(other);
      if (!this.jobs.has(job.transferId)) return;
      check(Date.now() < job.expires, "TRANSFER_EXPIRED");
      if (type === "withdraw" || type === "cancel") {
        check(m.code !== "NEW_INSTANCE" || !fromSource && job.phase === "approve");
        if (job.committing && fromSource) return;
        return this.end(job, m.code ?? "CANCELLED");
      }
      check(type === job.phase && fromSource === ["chunk", "commit"].includes(type));
      // 只有接收端逐帧确认后才放行下一块。最后一块经准备和源端复验才可提交。
      if (type === "approve") job.phase = "chunk";
      if (type === "chunk") {
        check(m.index === job.index);
        decodePart(m.data, m.index, job.bytes);
        job.phase = ++job.index === job.parts ? "ready" : "next";
      }
      if (type === "next") {
        check(m.index === job.index);
        job.phase = "chunk";
      }
      if (type === "ready") job.phase = "commit";
      if (type === "commit") {
        job.committing = true;
        job.phase = "applied";
      }
      if (type === "applied") return this.end(job, "OK");
      write(other.port, m);
    } catch (error) {
      this.end(job, job.committing ? unknown : safeCode(error.code, deny));
    }
  }
}
