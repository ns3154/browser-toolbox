// SPDX-License-Identifier: GPL-3.0-or-later
// 仅由已注册的静态工厂调用。资源地址固定，不把输入或配置拼入模块路径。
import { diagnostic } from "./limits.js";

export const factories = Object.freeze({
  "markdown.edit": async (ctx) => mount(ctx, await import("../01/index.js")),
  "code.format": async (ctx) => mount(ctx, await import("../02/index.js")),
  "text.batch": async (ctx) => mount(ctx, await import("../03/index.js")),
  "regex.test": async (ctx) => mount(ctx, await import("../04/index.js")),
  "cron.expression": async (ctx) => mount(ctx, await import("../05/index.js")),
  "json.diff": async (ctx) => mount(ctx, await import("../06/index.js")),
  "json.extract": async (ctx) => mount(ctx, await import("../07/index.js")),
  "json.entity": async (ctx) => mount(ctx, await import("../08/index.js")),
  "table.compare": async (ctx) => mount(ctx, await import("../09/index.js")),
  "url.parse": async (ctx) => mount(ctx, await import("../10/index.js")),
  "curl.convert": async (ctx) => mount(ctx, await import("../11/index.js")),
  "log.view": async (ctx) => mount(ctx, await import("../12/index.js")),
  "sql.restore": async (ctx) => mount(ctx, await import("../13/index.js")),
  "data.mask": async (ctx) => mount(ctx, await import("../14/index.js")),
  "link.extract": async (ctx) => mount(ctx, await import("../15/index.js")),
  "page.read": async (ctx) => mount(ctx, await import("../16/index.js")),
  "page.outline": async (ctx) => mount(ctx, await import("../17/index.js")),
  "page.capture": async (ctx) => mount(ctx, await import("../18/index.js")),
  "color.pick": async (ctx) => mount(ctx, await import("../19/index.js")),
  "image.compress": async (ctx) => mount(ctx, await import("../20/index.js")),
  "image.ocr": async (ctx) => mount(ctx, await import("../21/index.js")),
});

export const styles = Object.freeze({
  "markdown.edit": "studio/01/style.css",
  "code.format": "studio/02/style.css",
  "text.batch": "studio/03/style.css",
  "regex.test": "studio/04/style.css",
  "cron.expression": "studio/05/style.css",
  "json.diff": "studio/06/style.css",
  "json.extract": "studio/07/style.css",
  "json.entity": "studio/08/style.css",
  "table.compare": "studio/09/style.css",
  "url.parse": "studio/10/style.css",
  "curl.convert": "studio/11/style.css",
  "log.view": "studio/12/style.css",
  "sql.restore": "studio/13/style.css",
  "data.mask": "studio/14/style.css",
  "link.extract": "studio/15/style.css",
  "page.read": "studio/16/style.css",
  "page.outline": "studio/17/style.css",
  "page.capture": "studio/18/style.css",
  "color.pick": "studio/19/style.css",
  "image.compress": "studio/20/style.css",
  "image.ocr": "studio/21/style.css",
});

function mount(ctx, module) {
  if (!ctx.isCurrent()) throw diagnostic("CANCELLED");
  return module.mount(ctx);
}

// 同文档同工具只插一条链接。取消只撤回当前等待者，最后一人离开才移除未完成的链接。
const sheets = new WeakMap();
export async function loadStyle(id, signal) {
  if (!Object.hasOwn(styles, id)) throw diagnostic("UNSUPPORTED_TYPE");
  if (signal?.aborted) throw diagnostic("CANCELLED");
  const existing = [...document.querySelectorAll("link[data-studio-style]")].find((link) =>
    link.dataset.studioStyle === id && sheets.has(link)
  );
  const link = existing ?? document.createElement("link");
  if (!existing) {
    link.rel = "stylesheet";
    link.dataset.studioStyle = id;
    link.href = styles[id];
    sheets.set(link, { loaded: false, waiting: 0 });
  }
  const state = sheets.get(link);
  if (state.loaded) return;
  await new Promise((resolve, reject) => {
    state.waiting++;
    const complete = (code) => {
      clearTimeout(timer);
      link.removeEventListener("load", loaded);
      link.removeEventListener("error", failed);
      signal?.removeEventListener("abort", cancel);
      state.waiting--;
      if (code) {
        if (!state.loaded && !state.waiting) link.remove();
        reject(diagnostic(code));
      } else {
        state.loaded = true;
        resolve();
      }
    };
    const loaded = () => complete();
    const failed = () => complete("UNSUPPORTED_TYPE");
    const cancel = () => complete("CANCELLED");
    const timer = setTimeout(() => complete("TIMEOUT"), 10000);
    link.addEventListener("load", loaded);
    link.addEventListener("error", failed);
    signal?.addEventListener("abort", cancel, { once: true });
    if (!existing) document.head.append(link);
  });
}
