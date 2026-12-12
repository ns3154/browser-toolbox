// SPDX-License-Identifier: GPL-3.0-or-later
export function createMarkdownConverter() {
  let active = null, serial = 0, disposed = false;
  function cancel(code = "CANCELLED") {
    if (!active) return;
    const job = active;
    active = null;
    clearTimeout(job.timer);
    job.worker.terminate();
    job.reject(Object.assign(new Error(code), { code }));
  }
  function convert(payload) {
    if (disposed) {
      return Promise.reject(Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }));
    }
    cancel();
    const generation = payload.generation ?? ++serial;
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
      } catch {
        reject(Object.assign(new Error("WORKER_FAILED"), { code: "WORKER_FAILED" }));
        return;
      }
      const job = { worker, reject, generation, timer: null };
      active = job;
      const finish = (error, result) => {
        if (active !== job) return;
        active = null;
        clearTimeout(job.timer);
        worker.terminate();
        if (error) reject(Object.assign(new Error(error), { code: error }));
        else resolve(result);
      };
      job.timer = setTimeout(() => finish("TIMEOUT"), 5000);
      worker.onmessage = ({ data }) => {
        if (data?.generation !== generation) return;
        if (data.type === "result") finish(null, data.result);
        else if (data.type === "error") finish(data.code || "WORKER_FAILED");
      };
      worker.onerror = (event) => {
        event.preventDefault();
        finish("WORKER_FAILED");
      };
      try {
        worker.postMessage({ ...payload, type: "convert", generation });
      } catch {
        finish("WORKER_FAILED");
      }
    });
  }
  function dispose() {
    disposed = true;
    cancel();
  }
  return Object.freeze({ convert, cancel, dispose });
}
