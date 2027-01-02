// SPDX-License-Identifier: GPL-3.0-or-later
import {
  batchError, batchRequestError, batchSnapshot, TAB_BATCH_PORT,
} from "../../lib/browser_toolbox/tabs/tab_batch.js";

export { batchProtection, batchReasonKey, TAB_BATCH_LIMIT } from "../../lib/browser_toolbox/tabs/tab_batch.js";

export function createTabBatchClient(api, {
  generation, originId = () => null, onProgress = () => {},
} = {}) {
  let port = null, seq = 0, revision = 0, prepared = null, task = null, undoToken = null;
  const pending = new Map();

  function disconnect() {
    const old = port;
    port = prepared = task = undoToken = null;
    revision++;
    for (const resolve of pending.values()) resolve(batchError("disconnected"));
    pending.clear();
    try { old?.disconnect(); } catch { /* 离开页面时可能已经断连。 */ }
  }

  function connect() {
    const channel = api.runtime.connect({ name: TAB_BATCH_PORT });
    port = channel;
    channel.onDisconnect.addListener(() => {
      if (channel === port) disconnect();
    });
    channel.onMessage.addListener(({ type, state, requestId, result }) => {
      if (channel !== port) return;
      if (type === "progress") {
        if (task && state?.token === task.token) onProgress(state);
        return;
      }
      const resolve = pending.get(requestId);
      pending.delete(requestId);
      resolve?.(result || batchError("unavailable"));
    });
  }

  // 只有新预览允许建立连接。旧确认、撤销和暂停操作在重启后不能重放。
  function send(type, fields = {}) {
    if (!port && type !== "preview") return Promise.resolve(batchError("disconnected"));
    return new Promise((resolve) => {
      const requestId = ++seq;
      pending.set(requestId, resolve);
      try {
        if (!port) connect();
        port.postMessage({ type, requestId, ...fields });
      } catch {
        disconnect();
      }
    });
  }

  function cancel() {
    revision++;
    prepared = null;
    if (port && !task) void send("cancel");
  }

  function current(item) {
    return item.invalid || typeof generation === "function" && generation(item.tabId) === item.generation;
  }

  async function preview(action, items, options = {}) {
    if (task) return batchError("busy");
    const attempt = ++revision;
    prepared = null;
    const request = {
      action, items, originId: originId(),
      keep: action === "closeDuplicates" ? options.keep : [],
      includeIds: action === "close" ? options.includeIds : [],
      targetWindowId: action === "move" ? options.targetWindowId : null,
    };
    const error = batchRequestError(request);
    if (error) {
      cancel();
      return batchError(error);
    }
    request.items = items.map((item) => current(item) ? batchSnapshot(item) :
      { tabId: item.tabId, invalid: true });
    request.keep = request.keep.map(batchSnapshot);
    if (!request.keep.every(current)) {
      cancel();
      return batchError("keep");
    }
    const result = await send("preview", request);
    if (!result.ok) return result;
    if (attempt !== revision || !port) return batchError("expired");
    undoToken = result.undoToken;
    prepared = { result, token: result.token, request };
    return result;
  }

  async function command(type, active) {
    const result = await send(type, { token: active.token });
    if (task !== active) return result;
    if (result.ok) undoToken = result.undoToken;
    if (result.phase === "paused") active.paused = true;
    else task = null;
    return result;
  }

  async function start(plan) {
    if (task) return batchError("busy");
    if (!prepared || prepared.result !== plan || !port) return batchError("expired");
    const { request, token } = prepared;
    if (!request.items.every(current) || !request.keep.every(current) ||
        request.originId !== originId()) {
      cancel();
      return batchError("changed");
    }
    prepared = null;
    return await command("start", task = { token });
  }

  async function undo() {
    if (task) return batchError("busy");
    if (!undoToken || !port) return batchError("undo");
    prepared = null;
    revision++;
    return await command("undo", task = { token: undoToken });
  }

  async function resume(type) {
    if (!task?.paused) return batchError("expired");
    task.paused = false;
    return await command(type, task);
  }

  async function stop() {
    if (!task) return batchError("expired");
    if (!task.stopping) task.stopping = command("stop", task);
    return await task.stopping;
  }

  return Object.freeze({
    preview, start, undo, cancel, disconnect, stop,
    recheck: () => resume("recheck"), skip: () => resume("skip"),
    get canUndo() { return Boolean(undoToken); },
  });
}
