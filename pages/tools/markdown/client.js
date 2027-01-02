// SPDX-License-Identifier: GPL-3.0-or-later
// 工作台只持有自己领取的快照；刷新和关闭不会恢复旧内容。
export function createMarkdownClient(
  {
    onReady = () => {},
    onSnapshot = () => {},
    onProgress = () => {},
    onFailure = () => {},
    onDone = () => {},
    source = "command",
  } = {},
) {
  let port = null;
  let jobId = null;
  let active = null;
  let disposed = false;
  let started = false;
  const generations = new Map();
  const queue = [];
  const requests = new Map();
  const retries = new Set();

  function send(message) {
    if (!disposed && port) port.postMessage(message);
  }

  function next() {
    if (disposed || active != null || !jobId || !queue.length) return;
    const itemId = queue.shift();
    const generation = generations.get(itemId);
    active = { itemId, generation };
    send({ type: "CLAIM", jobId, itemId, generation });
  }

  async function receive(message) {
    if (disposed || !message || typeof message !== "object") return;
    // 未绑定任务时只能接收握手或失败，迟到的无来源错误不能中断已领取的任务。
    if (!jobId && message.type !== "READY") {
      if (message.type === "FAILED" && message.itemId == null) {
        dispose();
        onFailure({ code: message.code || "NO_JOB", retryable: false });
      }
      return;
    }
    if (message.jobId != null && jobId && message.jobId !== jobId) return;
    if (
      message.type === "READY" && !jobId && typeof message.jobId === "string" &&
      Array.isArray(message.items)
    ) {
      const items = [];
      for (const item of message.items) {
        if (
          !Number.isInteger(item?.itemId) || !Number.isInteger(item.generation) ||
          generations.has(item.itemId)
        ) continue;
        generations.set(item.itemId, item.generation);
        queue.push(item.itemId);
        items.push(item);
      }
      if (!message.jobId || !items.length) {
        dispose();
        onFailure({ code: "NO_JOB", retryable: false });
        return;
      }
      jobId = message.jobId;
      onReady({
        mode: message.mode,
        scope: message.scope,
        total: message.total,
        items,
      });
      next();
    } else if (
      message.type === "SNAPSHOT" && message.jobId === jobId &&
      active && active.itemId === message.itemId && active.generation === message.generation
    ) {
      if (active.receiving) return;
      const claimed = active;
      claimed.receiving = true;
      try {
        await onSnapshot({
          itemId: message.itemId,
          generation: message.generation,
          snapshot: message.snapshot,
          targets: message.targets,
          template: message.template,
          capturedRules: message.capturedRules,
        });
      } catch (_) {
        if (active === claimed && !disposed) {
          onFailure({
            itemId: message.itemId,
            generation: message.generation,
            code: "WORKSPACE_FAILED",
          });
        }
      }
      // 失败消息可能在转换回调等待期间推进队列，旧回调不能结束新领取。
      if (disposed || active !== claimed) return;
      send({ type: "ACK", jobId, itemId: message.itemId, generation: message.generation });
      active = null;
      next();
    } else if (message.type === "FAILED") {
      if (
        !generations.has(message.itemId) || generations.get(message.itemId) !== message.generation
      ) return;
      const queued = queue.indexOf(message.itemId);
      // 允许队列中的来源提前过期，也允许后台拒绝重试。已完成的来源不再处理旧错误。
      if (queued < 0 && active?.itemId !== message.itemId && !retries.has(message.itemId)) return;
      retries.delete(message.itemId);
      if (queued >= 0) queue.splice(queued, 1);
      onFailure({
        itemId: message.itemId,
        generation: message.generation,
        code: message.code,
        retryable: message.retryable === true,
      });
      if (active && active.itemId === message.itemId && active.generation === message.generation) {
        active = null;
        next();
      }
    } else if (message.type === "ITEM_READY") {
      if (
        !retries.has(message.itemId) || !Number.isInteger(message.generation) ||
        message.generation !== generations.get(message.itemId) + 1
      ) return;
      retries.delete(message.itemId);
      generations.set(message.itemId, message.generation);
      const queued = queue.indexOf(message.itemId);
      if (queued >= 0) queue.splice(queued, 1);
      queue.push(message.itemId);
      next();
    } else if (message.type === "PROGRESS") onProgress(message);
    else if (message.type === "DONE") onDone(message);
    else if (["IMAGE", "FOCUSED", "RULE_PREVIEW"].includes(message.type)) {
      const request = requests.get(message.requestId);
      if (!request || request.type !== message.type) return;
      requests.delete(message.requestId);
      clearTimeout(request.timer);
      if (message.code) {
        request.reject(Object.assign(new Error(message.code), { code: message.code }));
      } else request.resolve(message.type === "FOCUSED" ? true : message.data);
    }
  }

  function query(type, itemId, extra = {}) {
    if (!jobId || !generations.has(itemId) || disposed) {
      return Promise.reject(Object.assign(new Error("NO_JOB"), { code: "NO_JOB" }));
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(requestId);
        reject(Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" }));
      }, 15000);
      const responseType =
        { IMAGES: "IMAGE", FOCUS_SOURCE: "FOCUSED", PREVIEW_RULES: "RULE_PREVIEW" }[type];
      requests.set(requestId, { type: responseType, resolve, reject, timer });
      send({ type, jobId, itemId, generation: generations.get(itemId), requestId, ...extra });
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    queue.length = 0;
    for (const request of requests.values()) {
      clearTimeout(request.timer);
      request.reject(Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }));
    }
    requests.clear();
    retries.clear();
    port?.disconnect();
    port = null;
    jobId = null;
  }

  return {
    start() {
      if (started || disposed) return;
      started = true;
      if (source === "settings" || source === null) {
        onFailure({ code: "NO_SOURCE" });
        return;
      }
      port = chrome.runtime.connect({ name: "BrowserToolbox.markdown.v1" });
      port.onMessage.addListener((message) => {
        receive(message);
      });
      port.onDisconnect.addListener(() => {
        if (!disposed) {
          onFailure({ code: jobId ? "DISCONNECTED" : "NO_JOB" });
          dispose();
        }
      });
      send({ type: "HELLO", version: 1, instanceId: crypto.randomUUID() });
    },
    cancel() {
      if (jobId) send({ type: "CANCEL", jobId });
      dispose();
    },
    retry(itemId) {
      if (
        jobId && generations.has(itemId) && active?.itemId !== itemId &&
        !queue.includes(itemId) && !retries.has(itemId)
      ) {
        retries.add(itemId);
        send({ type: "RETRY", jobId, itemId, generation: generations.get(itemId) });
      }
    },
    image(itemId, assetId) {
      return query("IMAGES", itemId, { assetId });
    },
    previewRules(itemId, { rules, excludeRuleIds } = {}) {
      return query("PREVIEW_RULES", itemId, { rules, excludeRuleIds });
    },
    focusSource(itemId) {
      return query("FOCUS_SOURCE", itemId);
    },
    dispose,
  };
}
