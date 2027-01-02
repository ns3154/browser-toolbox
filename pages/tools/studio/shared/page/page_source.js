// SPDX-License-Identifier: GPL-3.0-or-later
import {
  check,
  dimensions,
  error,
  frame,
  MAX_JSON,
  MAX_PNG,
  parse,
  Parts,
  PORT,
  snapshotDigest,
  table,
} from "./wire.js";

let sending;
const chapters = new WeakMap();
const t = (key) => globalThis.BrowserToolboxI18n.message("studioPageSource" + key);
const reasons = {
  CANCELLED: "Cancel",
  SOURCE_CHANGED: "Changed",
  SELECTION_LOST: "Lost",
  RESTRICTED_PAGE: "Denied",
  TOOLS_DISABLED: "Disabled",
  LIMIT_EXCEEDED: "Limit",
  TIMEOUT: "Expired",
  TRANSFER_EXPIRED: "Expired",
  NO_EXTRACTION: "Empty",
  IMAGE_UNAVAILABLE: "Image",
  INVALID_OPTIONS: "Invalid",
};
const message = (e) => t(reasons[e?.code] || "Changed");

// MV3 Service Worker 重启后，先发一次性状态消息将其唤醒，避免长连接首帧丢失。
function wake(toolId, signal) {
  if (typeof chrome?.runtime?.sendMessage !== "function") return Promise.resolve();
  if (signal.aborted) return Promise.reject(error("CANCELLED"));
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", cancel);
      if (err) reject(err);
      else resolve();
    };
    const cancel = () => done(error("CANCELLED"));
    signal.addEventListener("abort", cancel, { once: true });
    let pending;
    try {
      pending = chrome.runtime.sendMessage({ handler: "browserToolbox.toolStatus", toolId });
    } catch {
      return done();
    }
    if (typeof pending?.then === "function") {
      pending.then(() => done(), () => done());
    } else {
      done();
    }
  });
}

function exchange(toolId, request, signal, onProgress) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(error("CANCELLED"));
    let port, parts, info, done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      parts = info = null;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      port?.disconnect();
      if (err) reject(err);
      else resolve(value);
    };
    const cancel = () => finish(error("CANCELLED"));
    const timer = setTimeout(() => finish(error("TIMEOUT")), 120000);
    signal.addEventListener("abort", cancel, { once: true });
    // 建立长连接并发送首帧；唤醒完成后再调用，避免与 Service Worker 重启竞态。
    const connect = () => {
      if (done) return;
      if (signal.aborted) return finish(error("CANCELLED"));
      try {
        port = chrome.runtime.connect({ name: PORT });
      } catch (e) {
        return finish(e);
      }
      port.onDisconnect.addListener(() => finish(error("TRANSFER_EXPIRED")));
      port.onMessage.addListener((m) => {
        if (done) return;
        try {
          frame(m);
          if (m.type === "error") return finish(error(m.code));
          if (m.type === "progress") return onProgress?.(m.value);
          if (m.type === "begin") {
            check(!parts);
            info = m;
            parts = new Parts(m.size, m.total, m.png ? MAX_PNG : MAX_JSON);
          } else if (m.type === "chunk") {
            parts.add(m);
            port.postMessage({ type: "ack", seq: m.seq });
          } else {
            check(m.type === "end" && parts);
            const bytes = parts.finish();
            if (info.png) {
              const value = {
                ...info.meta,
                ...dimensions(bytes),
                blob: new Blob([bytes], { type: "image/png" }),
              };
              finish(null, value);
            } else {
              const value = parse(bytes);
              finish(
                null,
                value && toolId === "table.compare" && ["receive", "pull"].includes(request.op)
                  ? table(value)
                  : value,
              );
            }
          }
        } catch (e) {
          finish(e);
        }
      });
      try {
        port.postMessage(frame({ toolId, ...request }));
      } catch (e) {
        finish(e);
      }
    };
    if (typeof chrome?.runtime?.sendMessage === "function") {
      wake(toolId, signal).then(connect, (e) => finish(e));
    } else {
      connect();
    }
  });
}

function choose(items, signal) {
  check(items.length, "RESTRICTED_PAGE");
  return new Promise((resolve, reject) => {
    const dialog = document.createElement("dialog");
    const before = document.activeElement;
    const stop = (value) => {
      signal.removeEventListener("abort", cancel);
      dialog.close();
      dialog.remove();
      before?.focus?.({ preventScroll: true });
      if (value) resolve(value);
      else reject(error("CANCELLED"));
    };
    const cancel = () => stop(null);
    dialog.style.cssText =
      "width:min(540px,90vw);max-height:80vh;color:var(--text,CanvasText);background:var(--surface,Canvas);border:1px solid var(--line,#bccac4);border-radius:12px;padding:20px";
    const title = document.createElement("h2");
    title.textContent = t("Pick");
    title.style.cssText = "font-size:1.15em;margin:0 0 16px";
    dialog.setAttribute("aria-label", title.textContent);
    dialog.append(title);
    for (const item of [...items, null]) {
      const b = document.createElement("button");
      b.type = "button";
      b.style.cssText =
        "display:block;width:100%;margin:6px 0;padding:10px;text-align:start;white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid var(--line,#bccac4);border-radius:6px;background:var(--subtle,ButtonFace);color:inherit;cursor:pointer;font:inherit;unicode-bidi:plaintext";
      b.textContent = item ? (item.title + "\n" + item.url) : t("Cancel");
      b.autofocus = !!item?.preferred;
      b.onclick = () => stop(item);
      dialog.append(b);
    }
    dialog.oncancel = (e) => {
      e.preventDefault();
      cancel();
    };
    document.body.append(dialog);
    dialog.showModal();
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}

export function createPageSource({ toolId, signal }) {
  let disposed = false, active;
  function cancel() {
    active?.abort();
  }
  function dispose() {
    disposed = true;
    cancel();
    signal?.removeEventListener("abort", dispose);
  }
  signal?.addEventListener("abort", dispose, { once: true });
  async function run(op, options = {}) {
    check(!disposed && !signal?.aborted && !options.signal?.aborted, "CANCELLED");
    check(!active, "BUSY");
    const job = active = new AbortController();
    options.signal?.addEventListener("abort", cancel, { once: true });
    const call = (data) => exchange(toolId, data, job.signal, options.onProgress);
    const verify = () =>
      check(!job.signal.aborted && (!options.valid || options.valid() === true), "CANCELLED");
    try {
      if (op === "list") return await call({ op });
      let { sourceId, scope, resumeId, blockId, assetId } = options;
      if (op === "reselect") {
        check(toolId === "link.extract" && typeof sourceId === "string" && sourceId);
        verify();
        const result = await call({ op, sourceId });
        verify();
        check(result?.focused === true, "SOURCE_CHANGED");
        return { focused: true };
      }
      if (!sourceId && ["pick", "request", "pull"].includes(op)) {
        const selected = await choose(await call({ op: "list" }), job.signal);
        if (op === "pick") return selected;
        sourceId = selected.sourceId;
      }
      verify();
      const value = await call({
        op,
        sourceId,
        scope,
        resumeId,
        blockId,
        assetId,
        digest: options.digest,
      });
      verify();
      if (op === "request" && toolId === "page.outline" && value.scope === "chapter") {
        chapters.set(value, { sourceId: value.sourceId, snapshot: value.snapshot });
      }
      return value;
    } finally {
      active = null;
      options.signal?.removeEventListener("abort", cancel);
    }
  }
  return {
    cancel,
    dispose,
    message,
    list: (opts) => run("list", opts),
    pick: (opts) => run("pick", opts),
    reselect: (opts) => run("reselect", opts),
    request: (opts) => run("request", opts),
    pull: (opts) => run("pull", opts),
    receive: (opts) => run("receive", opts),
    image: (opts) => run("image", opts),
    locate: (opts) => run("locate", opts),
    async withChapter(result, send) {
      const known = chapters.get(result);
      check(
        !sending && known && known.snapshot === result.snapshot && !disposed && !signal?.aborted,
        "SOURCE_CHANGED",
      );
      sending = known;
      try {
        return await send();
      } finally {
        sending = null;
      }
    },
    async attach(snapshot) {
      const current = sending;
      if (!current || toolId !== "page.read") return null;
      const digest = await snapshotDigest(snapshot);
      if (current !== sending) return null;
      const value = await run("attach", { digest, sourceId: current.sourceId });
      return current === sending ? value : null;
    },
  };
}

export async function openPageActionFromDirectory(action, { signal } = {}) {
  const scope = String(action).replace(/^page:/, "");
  const page = createPageSource({ toolId: "page:" + scope, signal });
  try {
    check(["tables", "images", "highlight"].includes(scope));
    return await page.request({ scope });
  } catch (e) {
    return { ok: false, code: e.code || "SOURCE_CHANGED", message: message(e) };
  } finally {
    page.dispose();
  }
}
