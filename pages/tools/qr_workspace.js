// SPDX-License-Identifier: GPL-3.0-or-later
import {
  action,
  icon,
  labelAction,
  mountPanes,
  node,
  panel,
  segments,
  t,
} from "./workbench_view.js";
import {
  checkImageFile,
  IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
  MAX_QR_BYTES,
  qrBytes,
  QrError,
  runQrWorker,
} from "./qr_tool.js";

function canvas(id, title) {
  const element = node("canvas");
  element.id = id;
  element.setAttribute("role", "img");
  element.setAttribute("aria-labelledby", title);
  return element;
}

function draw(canvas, { pixels, width, height }) {
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").putImageData(new ImageData(pixels, width, height), 0, 0);
  canvas.hidden = false;
}

function asPng(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new QrError("toolQrFailed")),
      "image/png",
    );
  });
}

export function mountQr(ctx) {
  // 只有用户操作推进代次。工作台预填和异步结果本身不能让同一次交接失效。
  let interactionRevision = 0;
  const mode = segments(
    "qr-mode",
    t("toolMode"),
    [
      ["generate", t("toolCategoryGenerate")],
      ["decode", t("toolQrReadImage")],
    ],
    "generate",
    () => {
      interactionRevision++;
      renderMode();
      refresh();
    },
  );
  const note = node("span", "workbench-toolbar-note");
  note.id = "qr-note";
  ctx.toolbar.append(mode.element, note);

  const clear = action("toolCodecClear", {
    id: "tool-input-clear",
    run() {
      interactionRevision++;
      if (mode.value === "generate") set("");
      refresh();
      (mode.value === "generate" ? input : choose).focus();
    },
  });
  const file = node("input");
  file.id = "tool-file";
  file.type = "file";
  file.accept = IMAGE_TYPES.join(",");
  file.hidden = true;
  file.setAttribute("aria-label", t("toolQrChoose"));
  const choose = action("toolQrChoose", {
    id: "tool-file-trigger",
    glyph: "document",
    run: () => file.click(),
  });
  choose.setAttribute("aria-controls", file.id);
  const source = panel("", { id: "tool-input-pane", actions: [choose, clear] });
  const input = node("textarea", "qr-input");
  input.id = "tool-input";
  input.placeholder = t("toolQrInputHint");
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("autocorrect", "off");
  input.setAttribute("aria-labelledby", source.heading.id);
  input.setAttribute("aria-describedby", "qr-note tool-status");
  const imageStage = node("div", "qr-stage");
  const original = canvas("qr-source-preview", source.heading.id);
  const formats = node("p", "qr-hint", t("toolQrFormats", { size: MAX_IMAGE_BYTES / 1024 ** 2 }));
  formats.id = "qr-formats";
  choose.setAttribute("aria-describedby", formats.id);
  imageStage.append(original, formats);
  source.element.append(input, file, imageStage);

  const copy = action("toolCodecCopyShort", {
    id: "tool-copy",
    glyph: "copy",
    primary: true,
    run: copyResult,
  });
  const download = action("toolDownloadShort", {
    id: "tool-download",
    glyph: "download",
    run: saveResult,
  });
  const result = panel("", {
    id: "tool-result-workspace",
    result: true,
    actions: [copy, download],
  });
  const preview = canvas("qr-preview", result.heading.id);
  const output = node("pre", "qr-output");
  output.id = "tool-output";
  output.tabIndex = 0;
  output.setAttribute("aria-labelledby", result.heading.id);
  const stage = node("div", "qr-stage");
  const empty = node("div", "qr-hint");
  const hint = node("p");
  empty.append(icon("grid"), hint);
  stage.append(empty, preview);
  result.element.append(stage, output);
  mountPanes(ctx, source, result).classList.add("qr-panes");

  let originalText = null;
  let active;
  let timer;
  let png;
  function set(text) {
    input.value = text;
    // 选区已可见时就允许清空，无需等待工作台的确认回执。
    if (mode.value === "generate") clear.disabled = !input.value;
    // 一次性选区交接可能包含 CRLF，编辑框会自动将它改为 LF。
    originalText = input.value === text ? null : text;
  }

  function renderMode() {
    const decode = mode.value === "decode";
    input.hidden = decode;
    imageStage.hidden = choose.hidden = !decode;
    source.heading.textContent = t(decode ? "contextImage" : "toolQrText");
    result.heading.textContent = t(decode ? "toolQrResult" : "toolQrPreview");
    labelAction(copy, decode ? "toolCodecCopyShort" : "toolQrCopyImage", "copy");
    note.textContent = decode ? t("toolQrSafety") : t("toolQrBudget", { limit: MAX_QR_BYTES });
  }

  // 新输入先撤掉旧图和导出权限。迟到的 Worker、PNG 或剪贴板回执不能恢复旧状态。
  function reset() {
    clearTimeout(timer);
    active?.abort();
    png = null;
    copy.disabled = download.disabled = true;
    output.textContent = "";
    output.hidden = true;
    for (const element of [preview, original]) {
      element.hidden = true;
      element.width = 0;
    }
    result.detail.textContent = source.detail.textContent = "";
    stage.hidden = empty.hidden = false;
    hint.textContent = t(mode.value === "decode" ? "toolQrAwaitImage" : "toolQrAwaitText");
    input.removeAttribute("aria-invalid");
    ctx.stats();
    ctx.status("");
  }

  async function refresh(selected = null) {
    if (ctx.signal?.aborted) return;
    reset();
    const decode = mode.value === "decode";
    const text = originalText ?? input.value;
    clear.disabled = decode ? !selected : !text;
    if (clear.disabled) return;
    active = new AbortController();
    const { signal } = active;
    try {
      if (decode) checkImageFile(selected);
      else ctx.stats(t("toolCodecInputCount", { count: qrBytes(text).length }));
      const request = decode
        ? { mode: "decode", file: selected }
        : { mode: "generate", input: text };
      hint.textContent = t("toolQrProcessing");
      ctx.status(hint.textContent);
      const data = await runQrWorker(request, signal);
      if (signal.aborted) return;
      empty.hidden = true;
      if (decode) {
        draw(original, data);
        source.detail.textContent = `${data.source.width} × ${data.source.height}`;
        // 结果可能是网址、HTML 或脚本，只允许作为不可执行的纯文本显示。
        output.textContent = data.text;
        output.hidden = false;
        stage.hidden = true;
        result.detail.textContent = "TXT";
      } else {
        draw(preview, data);
        const blob = await asPng(preview);
        if (signal.aborted) return;
        png = blob;
        result.detail.textContent = `PNG · ${data.width} × ${data.height}`;
      }
      copy.disabled = download.disabled = false;
      ctx.status(t(decode ? "toolQrRead" : "toolQrCreated"), { ok: true });
    } catch (error) {
      if (signal.aborted) return;
      reset();
      const message = t(error instanceof QrError ? error.messageKey : "toolQrFailed", {
        limit: MAX_QR_BYTES,
        side: MAX_IMAGE_SIDE,
        pixels: MAX_IMAGE_PIXELS,
      });
      if (!decode) input.setAttribute("aria-invalid", "true");
      hint.textContent = message;
      ctx.status(message, { error: true });
    }
  }

  async function copyResult() {
    if (copy.disabled || active.signal.aborted) return;
    if (!png) return ctx.copy(output.textContent);
    const { signal } = active;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      if (!signal.aborted) ctx.toast(t("toolCopied"));
    } catch {
      if (!signal.aborted) ctx.toast(t("toolQrImageCopyFailed"), true);
    }
  }

  function saveResult() {
    if (download.disabled || active.signal.aborted) return;
    const runtime = globalThis.BrowserToolboxToolRuntime;
    try {
      if (png) runtime.downloadBytes(png, "browser-toolbox-qr.png", "image/png");
      else runtime.downloadText(output.textContent, "browser-toolbox-qr.txt");
      ctx.toast(t("toolDownloaded"));
    } catch {
      ctx.toast(t("toolQrDownloadFailed"), true);
    }
  }

  input.addEventListener("input", () => {
    interactionRevision++;
    originalText = null;
    reset();
    clear.disabled = !input.value;
    if (input.value) timer = setTimeout(refresh, 160);
  });
  file.addEventListener("change", () => {
    const [selected] = file.files;
    file.value = "";
    if (!selected || mode.value !== "decode") return;
    interactionRevision++;
    refresh(selected);
  });
  ctx.signal?.addEventListener("abort", () => {
    set("");
    reset();
    clear.disabled = true;
  }, { once: true });
  renderMode();
  reset();
  clear.disabled = true;
  return {
    input: { set },
    refresh,
    get interactionRevision() {
      return interactionRevision;
    },
  };
}

globalThis.BrowserToolboxQrWorkspace = Object.freeze({ mount: mountQr });
