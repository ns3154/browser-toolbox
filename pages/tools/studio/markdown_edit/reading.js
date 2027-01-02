// SPDX-License-Identifier: GPL-3.0-or-later
import "../../../../lib/browser_toolbox/tools/markdown_contract.js";
import { action, node, panel, t } from "../../workbench_view.js";
import { createMarkdownConverter } from "../../markdown/worker_client.js";
import { assertInputBudget, diagnostic, LIMITS } from "../shared/limits.js";
import { indexText } from "./edit.js";

export function readingRequest(snapshot) {
  const validation = globalThis.BrowserToolboxMarkdownContract.validateSnapshot(snapshot, []);
  if (!validation.ok) {
    throw diagnostic(
      validation.errors.includes("LIMIT_EXCEEDED") ? "LIMIT_EXCEEDED" : "UNSUPPORTED_TYPE",
    );
  }
  // 局部来源已是普通正文，不借用整页的标题、地址或附件授权。
  return {
    snapshot,
    selectionSpec: { kind: snapshot.scope },
    template: { includeTitle: snapshot.scope === "page", includeSource: snapshot.scope === "page" },
  };
}

export function readingText(result) {
  // 仅收紧标题到出处/代码的段距。保留代码内部的空白和小数，不解析用户文本为 HTML。
  const raw = result.markdown.replace(/\n$/, "");
  const lines = raw.split("\n", LIMITS.previewLines + 1);
  if (lines.length > LIMITS.previewLines) return raw;
  let fence = "";
  const output = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (line.startsWith(fence) && !line.slice(fence.length).trim()) fence = "";
    } else {
      const mark = /^(`{3,}|~{3,})/.exec(line);
      if (mark) fence = mark[1];
      else if (
        !line && /^#{1,6} /.test(lines[i - 1]) &&
        /^(?:`{3,}|~{3,}|[^[] {0,1}\[|[^\n[]{1,64}\[[^\n]+\]\(https?:\/\/)/.test(lines[i + 1] || "")
      ) continue;
    }
    output.push(line);
  }
  return output.join("\n");
}

export function sendButton(ctx, getText) {
  const button = action("studio01Send", {
    id: "s01-send",
    run: async () => {
      if (
        button.hidden || button.disabled || !ctx.handoff || !ctx.isCurrent() ||
        ctx.canHandoff?.("markdown.edit") === false
      ) return;
      const value = getText();
      if (value) await ctx.handoff("markdown.edit", { kind: "markdown", text: value });
    },
  });
  button.hidden = !ctx.handoff || ctx.canHandoff?.("markdown.edit") === false;
  return button;
}

// 限定入口从不实例化抓取客户端、图片会话、压缩包或全文草稿通道。
export function mountReading(ctx) {
  const converter = createMarkdownConverter();
  const receipts = new Set();
  let ticket = null, working = false, owner;
  function discard() {
    owner?.removeEventListener("abort", discard);
    ticket = owner = null;
  }
  const source = node("textarea", "editor-text md-source");
  source.id = "markdown-source";
  source.spellcheck = false;
  source.autocomplete = "off";
  source.wrap = "off";
  source.readOnly = true;
  let original = null, revision = 0, selectionRevision = 0, composing = false, disposed = false;
  const dirty = () => composing || original !== null && source.value !== original;
  const send = sendButton(ctx, () => !disposed && source.value);
  const download = () =>
    !disposed && !save.disabled &&
    ctx.download(source.value, t("studio01Untitled"), "text/markdown;charset=utf-8");
  const save = action("toolMarkdownDownload", {
    id: "markdown-download",
    run: () => {
      if (!download()) ctx.toast(t("studio01Failed"), true);
    },
  });
  const copy = action("toolMarkdownCopy", {
    id: "markdown-copy",
    run: async () => {
      if (!await ctx.copy(source.value) && ctx.isCurrent()) source.select();
    },
  });
  const stop = action("toolMarkdownCancel", { run: () => converter.cancel() });
  const view = panel(t("studio01Reading"), {
    id: "markdown-source-pane",
    actions: [stop, save, copy, send],
  });
  source.setAttribute("aria-labelledby", view.heading.id);
  const editor = node("div", "workbench-editor"),
    gutter = node("pre", "editor-gutter"),
    area = node("div", "editor-area");
  gutter.setAttribute("aria-hidden", "true");
  area.append(source);
  editor.append(gutter, area);
  view.element.append(editor);
  ctx.root.classList.add("md-reading");
  ctx.footer.before(view.element);
  source.addEventListener("scroll", () => gutter.scrollTop = source.scrollTop);
  function update() {
    if (disposed) return;
    let allowed = !composing && !!source.value;
    try {
      assertInputBudget("markdown.edit", source.value);
    } catch {
      allowed = false;
    }
    send.disabled = !allowed;
    save.disabled = copy.disabled = composing || !source.value;
    stop.hidden = !working;
    send.disabled ||= working;
    const info = indexText(source.value);
    gutter.textContent = Array.from({ length: Math.min(5000, info.lines) }, (_, i) => i + 1).join(
      "\n",
    );
    ctx.stats(t("studio01Totals", info));
    ctx.status(
      !allowed && !composing && source.value
        ? t("studio01Limit")
        : dirty()
        ? t("studio01Dirty")
        : "",
      { warning: dirty() },
    );
    ctx.setDirty(dirty());
  }
  function change() {
    if (disposed) return;
    discard();
    revision++;
    ctx.changed();
    update();
  }
  source.addEventListener("input", change);
  source.addEventListener("compositionstart", () => {
    composing = true;
    change();
  });
  source.addEventListener("compositionend", () => {
    composing = false;
    change();
  });
  const position = () =>
    [source.selectionStart, source.selectionEnd, source.selectionDirection].join("/");
  let lastPosition = position();
  function select() {
    if (disposed || lastPosition === position()) return;
    lastPosition = position();
    discard();
    selectionRevision++;
    ctx.changed("selection");
  }
  for (const event of ["select", "selectionchange", "keyup", "click", "blur"]) {
    source.addEventListener(event, select);
  }
  function valid(slice, options) {
    return !disposed && !composing && ctx.isCurrent() && options?.signal &&
      !options.signal.aborted &&
      typeof options.transferId === "string" && !!options.transferId &&
      !receipts.has(options.transferId) &&
      options.mode === "replace" && slice?.sourceTool === "page.read" &&
      slice.kind === "snapshot" &&
      options.targetRevision === revision && options.selectionRevision === selectionRevision &&
      (options.slot ?? "input") === "input";
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    discard();
    receipts.clear();
    converter.dispose();
    original = null;
    source.value = "";
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  return {
    refresh: update,
    dispose,
    suspend() {
      discard();
      converter.cancel();
    },
    download,
    get dirty() {
      return dirty();
    },
    inspectInput: () => ({
      occupied: original !== null,
      dirty: dirty(),
      revision,
      selectionRevision,
      position: position(),
    }),
    async prepareInput(slice, options) {
      if (working || !valid(slice, options)) return { ok: false, code: "TARGET_CHANGED" };
      const request = readingRequest(slice.data);
      const cancel = () => converter.cancel();
      const before = position();
      options.signal.addEventListener("abort", cancel, { once: true });
      working = true;
      discard();
      update();
      try {
        ctx.status(t("toolMarkdownLoading"));
        const result = await converter.convert({
          ...request,
          locale: document.documentElement.lang.replace("-", "_"),
        });
        if (!valid(slice, options) || before !== position()) {
          return { ok: false, code: "TARGET_CHANGED" };
        }
        const text = readingText(result);
        if (!text) return false;
        owner = options.signal;
        owner.addEventListener("abort", discard, { once: true });
        ticket = Object.freeze({
          text,
          transferId: options.transferId,
          origin: slice.originLabel,
          before,
        });
        return ticket;
      } finally {
        working = false;
        options.signal.removeEventListener("abort", cancel);
        if (!disposed) update();
      }
    },
    acceptInput(slice, options) {
      const prepared = options?.prepared;
      if (
        !valid(slice, options) || owner !== options.signal || !ticket || ticket !== prepared ||
        ticket.before !== position() ||
        ticket.transferId !== options.transferId
      ) return { ok: false, code: "TARGET_CHANGED" };
      receipts.add(options.transferId);
      discard();
      source.value = original = prepared.text;
      source.readOnly = false;
      source.setSelectionRange(0, 0);
      lastPosition = position();
      view.detail.textContent = prepared.origin || "";
      change();
      return true;
    },
  };
}
