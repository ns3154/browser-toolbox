// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic } from "../limits.js";
import {
  allowed,
  check,
  codes,
  decodePart,
  encodePart,
  PART_BYTES,
  PORT_NAME,
  safeCode,
  selectionSlot,
  validateFrame,
  validateSize,
  validId,
  write,
} from "./protocol.js";
import { prepareTransfer, summarize } from "./slice.js";
import {
  available,
  captureSource,
  captureTarget,
  lifetime,
  localTransfer,
  readState,
  watchAccess,
} from "./transaction.js";

export { prepareTransfer, selectionSlot };
export { selectionNoticeKey, toolStatus, validateLaunch } from "./transaction.js";
export const handoffMessageKey = (code) => codes[safeCode(code)];
const endpoints = new WeakMap();
const unknown = "RECEIPT_UNKNOWN";
const rejection = (error) =>
  error?.code === "NEW_INSTANCE" && !error.confirmed ? "CANCELLED" : safeCode(error?.code);
const failure = (code) => ({ ok: false, code });
const uuid = () => crypto.randomUUID();

// 发送和重组均使用 02 的同一生成器核对完整文本，避免结构已脱敏而代码另附原值。
async function verifyPython(slice) {
  const { generatePython } = await import("../../code_format/python.js");
  check(generatePython(slice.request) === slice.text, "REVIEW_REQUIRED");
}

// 端口只随实例生命周期注册。断线后可重新登记和查询，但不会重放请求。
function channel(endpoint) {
  const pending = new Map(), incoming = new Map(), outgoing = new Map();
  const descriptions = new Map();
  const runtime = globalThis.chrome?.runtime;
  let port, registered, retry;
  // 首次登记可能碰到停用状态，重新聚焦、设置变化或用户主动列举时重新申请。
  globalThis.addEventListener?.("focus", open, { signal: endpoint.signal });
  const storage = globalThis.chrome?.storage?.onChanged;
  if (!endpoint.signal.aborted) storage?.addListener(open);
  function disconnect(current) {
    if (!current || current !== port) return;
    port = null;
    for (const item of pending.values()) item.reject(diagnostic("DISCONNECTED"));
    pending.clear();
    descriptions.clear();
    for (const job of incoming.values()) job.life.abort("DISCONNECTED");
    incoming.clear();
    for (const job of outgoing.values()) job.resolve(failure(job.sent ? unknown : "DISCONNECTED"));
    outgoing.clear();
    try {
      current.disconnect();
    } catch (_) { /* 已关闭。 */ }
    if (registered && !endpoint.signal.aborted) retry = setTimeout(open, 500);
    registered = false;
  }
  endpoint.signal.addEventListener("abort", () => {
    storage?.removeListener(open);
    clearTimeout(retry);
    disconnect(port);
  }, { once: true });

  function open() {
    if (port || endpoint.signal.aborted) return;
    try {
      const current = port = runtime.connect({ name: PORT_NAME });
      current.onDisconnect.addListener(() => disconnect(current));
      current.onMessage.addListener((message) => {
        if (current === port) handle(message).catch(() => disconnect(current));
      });
      write(port, {
        type: "register",
        toolId: endpoint.toolId,
        receiver: typeof endpoint.apply === "function" &&
          endpoint.apply.constructor.name !== "AsyncFunction",
      });
    } catch (_) {
      disconnect(port);
    }
  }

  function request(type, data, life, job) {
    open();
    check(port, "DISCONNECTED");
    const requestId = uuid();
    const current = port;
    const promise = new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject, type, job });
      write(current, { type, requestId, ...data });
    });
    return life.wait(promise).finally(() => {
      if (pending.delete(requestId) && type === "offer" && port === current) {
        write(current, { type: "withdraw", requestId });
      }
    });
  }

  function cancel(job, code) {
    if (!incoming.delete(job.transferId)) return;
    job.life.abort(code);
    if (port === job.port) write(port, { type: "cancel", transferId: job.transferId, code });
  }

  async function receive(message) {
    const { type, transferId, summary } = message;
    let job = incoming.get(transferId);
    if (type === "inspect") {
      check(!job && !endpoint.receipts.has(transferId) && summary.targetTool === endpoint.toolId);
      const life = lifetime(endpoint.signal);
      watchAccess(life, summary.sourceTool, endpoint.toolId);
      job = { life, port, transferId, summary, index: 0, bytes: message.bytes, phase: "inspect" };
      incoming.set(transferId, job);
      life.signal.addEventListener("abort", () => cancel(job, safeCode(life.signal.reason.code)), {
        once: true,
      });
    }
    check(job && type === job.phase);
    try {
      if (type === "inspect") {
        const expected = descriptions.get(message.descriptionId);
        descriptions.delete(message.descriptionId);
        check(
          expected && expected.slot === summary.slot &&
            expected.revision === message.targetRevision &&
            expected.selectionRevision === message.targetSelectionRevision,
          "TARGET_CHANGED",
        );
        job.target = captureTarget(endpoint, summary, transferId, job.life, expected);
        await job.target.inspect();
        job.target.verify();
        job.buffer = new Uint8Array(job.bytes);
        job.phase = "chunk";
        return write(job.port, { type: "approve", transferId });
      }
      job.target.verify();
      if (type === "chunk") {
        check(message.index === job.index);
        const raw = decodePart(message.data, job.index, job.bytes);
        const offset = PART_BYTES * job.index++;
        for (let i = 0; i < raw.length; i++) job.buffer[offset + i] = raw.charCodeAt(i);
        if (offset + raw.length < job.bytes) {
          return write(job.port, { type: "next", transferId, index: job.index });
        }
        job.phase = "preparing";
        const text = new TextDecoder("utf-8", { fatal: true }).decode(job.buffer);
        job.buffer = null;
        const slice = prepareTransfer(job.summary.sourceTool, endpoint.toolId, JSON.parse(text));
        if (slice.language === "python") await job.life.wait(verifyPython(slice));
        check(JSON.stringify(summarize(slice, endpoint.toolId)) === JSON.stringify(job.summary));
        await job.target.prepare(slice);
        job.target.verify();
        job.phase = "commit";
        return write(job.port, { type: "ready", transferId });
      }
      job.phase = "applied";
      job.target.commit();
      // 同步提交后资源已归视图。回执途中断线不能再取消已接管的对象。
      incoming.delete(transferId);
      job.life.finish();
      write(job.port, { type: "applied", transferId });
    } catch (error) {
      cancel(job, rejection(error));
    }
  }

  async function handle(m) {
    validateFrame(m);
    const { type, requestId, transferId } = m;
    if (type === "registered") {
      check(!registered);
      registered = true;
      return;
    }
    check(registered);
    if (type === "describe") {
      if (!available(endpoint)) return write(port, { type: "unavailable", requestId });
      const { title, ...state } = readState(endpoint, m.slot);
      const { dirty, revision, selectionRevision } = state;
      // 落点只留在目标页，按本次列举编号复查，避免把光标位置发到后台。
      descriptions.set(requestId, { ...state, slot: m.slot });
      if (descriptions.size > 128) descriptions.delete(descriptions.keys().next().value);
      return write(port, {
        type: "described",
        requestId,
        title,
        dirty,
        revision,
        selectionRevision,
      });
    }
    if (requestId) {
      const item = pending.get(requestId);
      if (!item) return;
      check(
        { listed: "list", offered: "offer", rejected: "offer", receipt: "query" }[type] ===
          item.type,
      );
      pending.delete(requestId);
      // 同步登记，避免目标立即拒绝或断线时，回执先于来源的异步恢复抵达。
      if (type === "offered") outgoing.set(transferId, item.job);
      item.resolve(m);
      return;
    }
    if (type === "result") {
      const job = incoming.get(transferId);
      if (job) {
        incoming.delete(transferId);
        if (!m.ok) job.life.abort(m.code);
        job.life.finish();
      }
      outgoing.get(transferId)?.resolve(m);
      return;
    }
    if (["inspect", "chunk", "commit"].includes(type)) return await receive(m);
    const job = outgoing.get(transferId);
    check(job && job.phase === type);
    try {
      job.snapshot.verify();
      if (type === "ready") {
        job.sent = true;
        job.phase = "result";
        return write(port, { type: "commit", transferId });
      }
      if (type === "next") check(m.index === job.index);
      const index = job.index++;
      job.phase = job.index === job.parts ? "ready" : "next";
      write(port, { type: "chunk", transferId, index, data: encodePart(job.buffer, index) });
    } catch (error) {
      job.life.abort(safeCode(error.code));
    }
  }

  async function send(target, targetTool, slice, snapshot, life) {
    check(target?.toolId === targetTool && validId(target.instanceId));
    const summary = summarize(slice, targetTool);
    check(allowed(endpoint.toolId, targetTool, slice.kind, slice.slot, true));
    const buffer = new TextEncoder().encode(JSON.stringify(slice));
    const bytes = buffer.length, parts = Math.ceil(bytes / PART_BYTES);
    validateSize(summary, bytes, parts);
    snapshot.verify();
    const job = { snapshot, life, buffer, parts, index: 0, phase: "approve" };
    const completion = new Promise((resolve) => job.resolve = resolve);
    const reply = await request(
      "offer",
      {
        summary,
        bytes,
        parts,
        descriptionId: target.descriptionId,
        targetInstance: target.instanceId,
        targetRevision: target.revision,
        targetSelectionRevision: target.selectionRevision,
      },
      life,
      job,
    );
    if (reply.type === "rejected") return failure(reply.code);
    const { transferId } = reply;
    try {
      const result = await life.wait(completion);
      return result.ok ? { ok: true, transferId } : { ...failure(result.code), transferId };
    } catch (error) {
      const code = job.sent ? unknown : safeCode(error.code);
      if (port && !job.sent) write(port, { type: "cancel", transferId, code });
      return { ...failure(code), transferId };
    } finally {
      outgoing.delete(transferId);
    }
  }

  async function lookup(type, fields, signal) {
    const life = lifetime(endpoint.signal, signal);
    try {
      return await request(type, fields, life);
    } finally {
      life.finish();
    }
  }
  open();
  return { send, lookup, open };
}

export function createHandoff(options) {
  const controller = new AbortController();
  const dispose = () => controller.abort();
  if (options.signal?.aborted) dispose();
  else options.signal?.addEventListener("abort", dispose, { once: true });
  const receipts = new Map();
  const endpoint = {
    ...options,
    signal: controller.signal,
    receipts,
    remember(id, code) {
      receipts.set(id, code);
      if (receipts.size > 256) receipts.delete(receipts.keys().next().value);
    },
  };
  const remote = channel(endpoint);
  const { toolId } = endpoint;

  const instance = {
    toolId,
    dispose,
    reconnect: remote.open,
    canReceive: () => available(endpoint, true),
    async list(targetTool, options = {}) {
      const slot = (typeof options === "string" ? options : options.slot) ??
        selectionSlot(targetTool);
      if (!allowed(toolId, targetTool, undefined, slot, true)) return [];
      try {
        return (await remote.lookup("list", { targetTool, slot }, options.signal)).items;
      } catch (error) {
        endpoint.onStatus?.(failure(safeCode(error.code)));
        return [];
      }
    },
    async send(targetTool, input, { target, signal } = {}) {
      if (endpoint.sending || endpoint.receiving) return failure("TARGET_DIRTY");
      endpoint.sending = true;
      const local = endpoints.get(target);
      const life = lifetime(endpoint.signal, local?.signal, signal);
      watchAccess(life, toolId, targetTool);
      let transferId;
      try {
        const snapshot = captureSource(endpoint, life);
        const slice = prepareTransfer(toolId, targetTool, input);
        if (slice.language === "python") await life.wait(verifyPython(slice));
        check(snapshot.state.revision === slice.sourceRevision, "STALE_RESULT");
        check(snapshot.state.selectionRevision === slice.selectionRevision, "SELECTION_LOST");
        if (!local) return await remote.send(target, targetTool, slice, snapshot, life);
        check(local.toolId === targetTool);
        transferId = uuid();
        const result = await localTransfer(endpoint, local, slice, snapshot, life, transferId);
        endpoint.remember(transferId, "OK");
        return result;
      } catch (error) {
        const code = rejection(error);
        if (transferId) endpoint.remember(transferId, local.receipts.get(transferId) ?? code);
        life.abort(code);
        return { ...failure(code), transferId };
      } finally {
        endpoint.sending = false;
        life.finish();
      }
    },
    async query(transferId) {
      if (!validId(transferId)) return failure(unknown);
      try {
        const code = receipts.get(transferId) ??
          (await remote.lookup("query", { transferId })).code;
        return { ok: code === "OK", code, transferId };
      } catch (_) {
        return failure(unknown);
      }
    },
  };
  endpoints.set(instance, endpoint);
  return instance;
}
