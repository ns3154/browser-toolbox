// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "../shared/limits.js";

// 即使没有自定义规则也隔离结构解析、再编码和复验。停止时直接销毁线程。
export function calculate(request, signal) {
  return new Promise((resolve, reject) => {
    let worker, done = false;
    const start = performance.now();
    const budget = LIMITS.parseMs + (request.options.pattern ? LIMITS.regexMs : 0);
    const timeout = setTimeout(() => finish({ code: "TIMEOUT" }), budget);
    const abort = () => finish({ code: "CANCELLED" });
    function finish(data) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      worker?.terminate();
      if (data.code) reject(Object.assign(diagnostic(data.code), { line: data.line }));
      else resolve(data);
    }
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) =>
        finish(performance.now() - start >= budget ? { code: "TIMEOUT" } : data);
      worker.onerror = worker.onmessageerror = (e) => {
        e.preventDefault();
        finish({ code: "WORKER_ERROR" });
      };
      worker.postMessage(request);
    } catch {
      finish({ code: "WORKER_ERROR" });
    }
  });
}
