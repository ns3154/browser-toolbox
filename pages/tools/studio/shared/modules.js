// SPDX-License-Identifier: GPL-3.0-or-later
// 仅由已注册的静态工厂调用。资源地址固定，不把输入或配置拼入模块路径。
import { diagnostic } from "./limits.js";

export const factories = Object.freeze({
  "markdown.edit": async (ctx) => mount(ctx, await import("../markdown_edit/index.js")),
  "code.format": async (ctx) => mount(ctx, await import("../code_format/index.js")),
  "text.batch": async (ctx) => mount(ctx, await import("../text_batch/index.js")),
  "regex.test": async (ctx) => mount(ctx, await import("../regex_test/index.js")),
  "cron.expression": async (ctx) => mount(ctx, await import("../cron_expression/index.js")),
  "json.diff": async (ctx) => mount(ctx, await import("../json_diff/index.js")),
  "json.extract": async (ctx) => mount(ctx, await import("../json_extract/index.js")),
  "json.entity": async (ctx) => mount(ctx, await import("../json_entity/index.js")),
  "table.compare": async (ctx) => mount(ctx, await import("../table_compare/index.js")),
  "url.parse": async (ctx) => mount(ctx, await import("../url_parse/index.js")),
  "curl.convert": async (ctx) => mount(ctx, await import("../curl_convert/index.js")),
  "log.view": async (ctx) => mount(ctx, await import("../log_view/index.js")),
  "sql.restore": async (ctx) => mount(ctx, await import("../sql_restore/index.js")),
  "data.mask": async (ctx) => mount(ctx, await import("../data_mask/index.js")),
  "link.extract": async (ctx) => mount(ctx, await import("../link_extract/index.js")),
  "page.read": async (ctx) => mount(ctx, await import("../page_read/index.js")),
  "page.outline": async (ctx) => mount(ctx, await import("../page_outline/index.js")),
  "page.capture": async (ctx) => mount(ctx, await import("../page_capture/index.js")),
  "color.pick": async (ctx) => mount(ctx, await import("../color_pick/index.js")),
  "image.compress": async (ctx) => mount(ctx, await import("../image_compress/index.js")),
  "image.ocr": async (ctx) => mount(ctx, await import("../image_ocr/index.js")),
});

export const styles = Object.freeze({
  "markdown.edit": "studio/markdown_edit/style.css",
  "code.format": "studio/code_format/style.css",
  "text.batch": "studio/text_batch/style.css",
  "regex.test": "studio/regex_test/style.css",
  "cron.expression": "studio/cron_expression/style.css",
  "json.diff": "studio/json_diff/style.css",
  "json.extract": "studio/json_extract/style.css",
  "json.entity": "studio/json_entity/style.css",
  "table.compare": "studio/table_compare/style.css",
  "url.parse": "studio/url_parse/style.css",
  "curl.convert": "studio/curl_convert/style.css",
  "log.view": "studio/log_view/style.css",
  "sql.restore": "studio/sql_restore/style.css",
  "data.mask": "studio/data_mask/style.css",
  "link.extract": "studio/link_extract/style.css",
  "page.read": "studio/page_read/style.css",
  "page.outline": "studio/page_outline/style.css",
  "page.capture": "studio/page_capture/style.css",
  "color.pick": "studio/color_pick/style.css",
  "image.compress": "studio/image_compress/style.css",
  "image.ocr": "studio/image_ocr/style.css",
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
