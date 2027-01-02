// SPDX-License-Identifier: GPL-3.0-or-later
import { diagnostic, LIMITS } from "../shared/limits.js";

export function readSource(file, signal, progress) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) throw diagnostic("CANCELLED");
    if (file.size > LIMITS.logBytes) throw diagnostic("LIMIT_EXCEEDED");
    const worker = new Worker(new URL("./index_worker.js", import.meta.url), { type: "module" });
    const cancel = () => finish("CANCELLED");
    function finish(code, index) {
      worker.terminate();
      signal.removeEventListener("abort", cancel);
      if (code || !index?.size) reject(diagnostic(code || "EMPTY"));
      else resolve({ file, index });
    }
    signal.addEventListener("abort", cancel, { once: true });
    worker.onerror = worker.onmessageerror = (e) => {
      e.preventDefault();
      finish("READ_FAILED");
    };
    worker.onmessage = ({ data }) => {
      if (data.done) progress?.(data.done);
      else finish(data.code, data.index);
    };
    try {
      worker.postMessage(file);
    } catch {
      finish("READ_FAILED");
    }
  });
}
