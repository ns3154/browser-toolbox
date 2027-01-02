// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "../limits.js";

// 一次请求独占一个线程。同步回溯不会处理取消消息，必须从宿主终止。
export function runRegex(input, { signal, onRisk } = {}) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    let worker, finished = false;
    const cancel = () => finish("CANCELLED");
    const timer = setTimeout(() => finish("TIMEOUT"), LIMITS.regexMs);
    function finish(code, result, offset) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      worker?.terminate();
      if (code) reject(Object.assign(diagnostic(code), { offset }));
      else resolve(result);
    }
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) => {
        if (finished) return;
        if (performance.now() - start >= LIMITS.regexMs) return finish("TIMEOUT");
        if (data.risk) return onRisk?.();
        finish(data.code, data.result, data.offset);
      };
      worker.onerror = worker.onmessageerror = (event) => {
        event.preventDefault();
        finish("WORKER_ERROR");
      };
      worker.postMessage(input);
    } catch {
      finish("WORKER_ERROR");
    }
  });
}
