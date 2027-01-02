// SPDX-License-Identifier: GPL-3.0-or-later
// 各工具工作台与编码转换沿用同一条注册表路由。
let registry = globalThis.BrowserToolboxToolRegistry;
let runtime = globalThis.BrowserToolboxToolRuntime;
const message = (key) => globalThis.BrowserToolboxI18n.message(key);
const byId = (id) => document.getElementById(id);

// spanning 无痕后台无法枚举无痕扩展页；只向原生文档定向探测回应自己的身份。
const isTopLevelToolPage = globalThis.location?.href.split(/[?#]/)[0] ===
  chrome.runtime.getURL("pages/tools/index.html") && globalThis.window.top === globalThis.window;
if (isTopLevelToolPage) chrome.runtime.onMessage?.addListener((request, sender, respond) => {
  if (request?.name !== "BrowserToolboxProbeUiDocument" || sender?.id !== chrome.runtime.id ||
    chrome.extension?.inIncognitoContext !== true || document.prerendering ||
    location.href.split(/[?#]/)[0] !== chrome.runtime.getURL("pages/tools/index.html")) return false;
  chrome.runtime.getContexts({ documentIds: [request.documentId], incognito: true }).then((items) => {
    const item = items.find((value) => value.documentId === request.documentId && value.tabId === request.tabId &&
      value.frameId === 0 && value.incognito === true &&
      value.documentUrl?.split(/[?#]/)[0] === chrome.runtime.getURL("pages/tools/index.html"));
    respond({ nonce: request.nonce, context: item ? { documentId: item.documentId, tabId: item.tabId,
      frameId: item.frameId, incognito: true, documentUrl: item.documentUrl.split(/[?#]/)[0] } : null });
  }).catch(() => respond({ nonce: request.nonce, context: null }));
  return true;
});

function consumeInput(params, toolId) {
  return chrome.runtime.sendMessage({
    handler: "browserToolbox.consumeToolInput",
    token: params.get("inputToken"),
    toolId,
    source: params.get("source") || "action",
  });
}

function acknowledgeInput(params) {
  return chrome.runtime.sendMessage({ handler: "browserToolbox.ackToolInput", token: params.get("inputToken") })
    .catch(() => false);
}

function mountCodec(descriptor, implementation, params, { root = document, initialInput, signal, consume } = {}) {
  const byId = (id) => root === document ? document.getElementById(id) : root.querySelector(`#${id}`);
  const header = byId("tool-title");
  header.textContent = message(descriptor.titleKey);
  if (root === document) document.title = header.textContent;
  byId("tool-description").textContent = message(descriptor.descriptionKey);
  if (root === document) {
    document.body.dataset.toolId = descriptor.id;
    document.body.classList.add("browser-toolbox-tool-is-codec");
  }
  byId("tool-input-label").textContent = message("toolCodecInputLabel");
  const CODEC_TYPES = Object.freeze([
    {
      id: "base64",
      labelKey: "toolCodecBase64",
      hintKey: "toolCodecBase64Hint",
      encode: "base64Encode",
      decode: "base64Decode",
    },
    {
      id: "url",
      labelKey: "toolCodecUrl",
      hintKey: "toolCodecUrlHint",
      encode: "urlEncode",
      decode: "urlDecode",
    },
    {
      id: "uri",
      labelKey: "toolCodecUri",
      hintKey: "toolCodecUriHint",
      encode: "uriEncode",
      decode: "uriDecode",
    },
    {
      id: "unicode",
      labelKey: "toolCodecUnicode",
      hintKey: "toolCodecUnicodeHint",
      encode: "unicodeEncode",
      decode: "unicodeDecode",
    },
    {
      id: "unicodeEscape",
      labelKey: "toolCodecUnicodeEscape",
      hintKey: "toolCodecUnicodeEscapeHint",
      encode: "unicodeEscapeEncode",
      decode: "unicodeEscapeDecode",
    },
    {
      id: "jsonString",
      labelKey: "toolCodecJsonString",
      hintKey: "toolCodecJsonStringHint",
      encode: "jsonStringEncode",
      decode: "jsonStringDecode",
    },
    {
      id: "xml",
      labelKey: "toolCodecXml",
      hintKey: "toolCodecXmlHint",
      encode: "xmlEncode",
      decode: "xmlDecode",
    },
    {
      id: "ascii",
      labelKey: "toolCodecAscii",
      hintKey: "toolCodecAsciiHint",
      encode: "asciiEncode",
      decode: "asciiDecode",
    },
  ]);
  const ADVANCED_CODEC_TYPES = Object.freeze([
    {
      id: "binary",
      labelKey: "toolCodecBinary",
      hintKey: "toolCodecBytesHint",
      encode: "binaryEncode",
      decode: "binaryDecode",
    },
    {
      id: "octal",
      labelKey: "toolCodecOctal",
      hintKey: "toolCodecBytesHint",
      encode: "octalEncode",
      decode: "octalDecode",
    },
    {
      id: "decimal",
      labelKey: "toolCodecDecimal",
      hintKey: "toolCodecBytesHint",
      encode: "decimalEncode",
      decode: "decimalDecode",
    },
    {
      id: "dataUrl",
      labelKey: "toolCodecDataUrl",
      hintKey: "toolCodecDataUrlHint",
      encode: "dataUrlEncode",
      decode: "dataUrlDecode",
    },
    { id: "md5", labelKey: "toolCodecMd5", hintKey: "toolCodecMd5Hint", encode: "md5" },
  ]);

  const CODEC_DIRECTIONS = ["encode", "decode"];
  const CODEC_FILE_LINE_LIMIT = 20000;

  function codecPreviewLength(value, charLimit, lineLimit) {
    let end = Math.min(value.length, charLimit);
    let lines = 1;
    for (let index = 0; index < end; index++) {
      const char = value.charCodeAt(index);
      if (char === 13 || char === 10 || char === 0x85 || char === 0x2028 || char === 0x2029) {
        if (++lines > lineLimit) {
          end = index;
          break;
        }
        if (char === 13 && value.charCodeAt(index + 1) === 10) index++;
      }
    }
    // 不把 CRLF 或代理对拆在预览边界上。
    const previous = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if ((previous === 13 && next === 10) ||
      (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)) end--;
    return end;
  }

  function icon(name) {
    return globalThis.BrowserToolboxToolIcons?.createIcon(name, {
      className: "browser-toolbox-tool-icon",
    }) || document.createElement("span");
  }

  function setIcon(slotId, name) {
    const slot = byId(slotId);
    if (slot) slot.replaceChildren(icon(name));
  }

  function setStatus(value, error = false) {
    const status = byId("tool-status");
    if (status) {
      status.textContent = value;
      status.classList.toggle("is-error", error);
    }
  }

  function showSource(source) {
    state.source = source;
    byId("tool-input").value = activeCodecFile() ? "" : source?.text ?? "";
    updateFileName(source?.name);
  }

  function buildCodecLayout() {
    const workspace = byId("tool-workspace");
    const header = root.querySelector(".browser-toolbox-tools-header");
    const toolbar = byId("tool-header-toolbar");
    const localNote = header.querySelector(".browser-toolbox-local-badge");
    localNote.dataset.i18n = "toolCodecLocalOnly";
    localNote.textContent = message("toolCodecLocalOnly");
    localNote.after(byId("tool-restore"));
    const restoreLabel = document.createElement("span");
    restoreLabel.id = "codec-restore-label";
    byId("tool-restore").append(restoreLabel);
    toolbar.querySelector(".browser-toolbox-tool-actions").hidden = true;
    toolbar.setAttribute("role", "group");
    toolbar.setAttribute("aria-label", message("toolCodecType"));
    header.after(toolbar);
    workspace.removeAttribute("aria-labelledby");
    workspace.setAttribute("aria-label", message("toolCodecTransform"));

    const inputPanel = document.createElement("section");
    inputPanel.className = "browser-toolbox-codec-input-panel";
    inputPanel.setAttribute("aria-labelledby", "tool-input-title");
    const inputHeading = root.querySelector(".browser-toolbox-workspace-heading");
    inputHeading.classList.add("browser-toolbox-codec-pane-heading");
    inputHeading.firstElementChild.classList.add("browser-toolbox-codec-pane-label");
    inputHeading.firstElementChild.append(byId("tool-input-label"));
    byId("tool-input").setAttribute("aria-labelledby", "tool-input-title");
    byId("tool-input").setAttribute("aria-describedby", "tool-input-label codec-type-hint");

    const inputActions = document.createElement("div");
    inputActions.className = "browser-toolbox-codec-actions";
    const fileControl = root.querySelector(".browser-toolbox-tool-file");
    const fileButton = byId("tool-file-trigger");
    const fileLabel = document.createElement("span");
    fileLabel.textContent = message("toolFileChoose");
    fileButton.removeAttribute("data-i18n");
    fileButton.className = "browser-toolbox-codec-button";
    fileButton.replaceChildren(icon("document"), fileLabel);
    const clearButton = document.createElement("button");
    clearButton.id = "codec-clear";
    clearButton.type = "button";
    clearButton.className = "browser-toolbox-codec-button";
    clearButton.textContent = message("toolCodecClear");
    clearButton.addEventListener("click", clearCodecInput);
    inputActions.append(fileControl, clearButton);
    inputHeading.append(inputActions);

    const inputGrid = root.querySelector(".browser-toolbox-tool-input-grid");
    const oldInputWrap = inputGrid.querySelector('label[for="tool-input"]');
    const inputWrap = document.createElement("div");
    inputWrap.className = oldInputWrap.className;
    inputWrap.append(...oldInputWrap.childNodes);
    oldInputWrap.replaceWith(inputWrap);
    inputPanel.append(inputHeading, inputGrid);
    workspace.prepend(inputPanel);

    const fileSource = document.createElement("div");
    fileSource.id = "codec-file-source";
    fileSource.hidden = true;
    const fileInfo = document.createElement("p");
    fileInfo.id = "codec-file-info";
    const useText = document.createElement("button");
    useText.type = "button";
    useText.className = "browser-toolbox-codec-button";
    useText.textContent = message("toolCodecUseText");
    useText.addEventListener("click", clearCodecInput);
    fileSource.append(icon("document"), fileInfo, useText);
    inputGrid.querySelector(".browser-toolbox-tool-editor").append(fileSource);

    for (const direction of CODEC_DIRECTIONS) {
      setIcon(`codec-${direction}-copy-icon`, "copy");
      setIcon(`codec-${direction}-download-icon`, "download");
      byId(`codec-${direction}-copy`).addEventListener("click", () => copyCodecResult(direction));
      byId(`codec-${direction}-download`).addEventListener(
        "click",
        () => downloadCodecResult(direction),
      );
    }
    byId("tool-restore").className = "browser-toolbox-codec-button";
    byId("codec-statusbar").prepend(byId("tool-status"));
    byId("codec-statusbar").hidden = false;
    byId("codec-results").hidden = false;
    root.querySelector(".browser-toolbox-tool-footer").hidden = true;
    updateFileName();
  }

  function clearCodecInput() {
    const input = byId("tool-input");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  }

  function activeCodecFile() {
    const source = state.source;
    return source?.bytes && (state.codecType.id === "dataUrl" || !source.previewable) ? source : null;
  }

  function updateCodecFileSource() {
    const file = activeCodecFile();
    const input = byId("tool-input");
    if (file && !input.hidden) input.value = "";
    else if (!file && input.hidden && state.source?.bytes) input.value = state.source.text ?? "";
    byId("codec-file-source").hidden = !file;
    input.hidden = Boolean(file);
    if (file) {
      byId("codec-file-info").textContent = `${file.name}\n${
        file.mime || "application/octet-stream"
      } · ${file.bytes.length.toLocaleString()} ${message("toolCodecByteUnit")}`;
    }
  }

  function updateCodecRestoreLabel() {
    const key = state.originalSource
      ? "toolRestore"
      : "toolCodecRestoreExample";
    byId("codec-restore-label").textContent = message(key);
    const button = byId("tool-restore");
    button.dataset.i18nAriaLabel = key;
    button.dataset.i18nTitle = key;
    button.setAttribute("aria-label", message(key));
    button.title = message(key);
  }

  function markCodecSelection() {
    const type = state.codecType;
    for (const button of byId("tool-controls").querySelectorAll("[data-codec-type]")) {
      button.setAttribute("aria-pressed", String(button.dataset.codecType === type.id));
    }
    byId("codec-type-hint").textContent = message(type.hintKey);
    byId("codec-encode-title").textContent = message(
      type.decode ? "toolCodecEncodeResult" : "toolCodecDigestResult",
    );
    const fileInput = byId("tool-file");
    if (!fileInput.dataset.textAccept) fileInput.dataset.textAccept = fileInput.accept;
    fileInput.accept = type.id === "dataUrl" ? "" : fileInput.dataset.textAccept;
    updateCodecFileSource();
  }

  function selectCodecType(type) {
    if (state.codecType === type) return;
    state.codecType = type;
    state.fileError = false;
    state.inputRevision++;
    markCodecSelection();
    clearResult();
    scheduleAutoRun();
  }

  function buildCodecControls() {
    const controls = byId("tool-controls");
    controls.classList.add("browser-toolbox-codec-controls");
    for (
      const [types, labelKey, hintKey] of [
        [CODEC_TYPES, "toolCodecCommon", "toolCodecLiveHint"],
        [ADVANCED_CODEC_TYPES, "toolCodecMore", null],
      ]
    ) {
      const row = document.createElement("div");
      row.className = "browser-toolbox-codec-format-row";
      const label = document.createElement("span");
      label.textContent = message(labelKey);
      const options = document.createElement("div");
      options.className = "browser-toolbox-codec-formats";
      options.setAttribute("role", "group");
      options.setAttribute("aria-label", label.textContent);
      for (const type of types) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "browser-toolbox-codec-format";
        button.dataset.codecType = type.id;
        button.textContent = message(type.labelKey);
        button.addEventListener("click", () => selectCodecType(type));
        options.append(button);
      }
      const hint = document.createElement("p");
      if (hintKey) hint.textContent = message(hintKey);
      else hint.id = "codec-type-hint";
      row.append(label, options, hint);
      controls.append(row);
    }
    markCodecSelection();
  }

  function renderCodecResult(direction, { result = null, note = "" } = {}) {
    state.codecResults[direction] = result;
    const pane = byId(`codec-${direction}-result`);
    const output = pane.querySelector("pre");
    const fullOutput = result?.output ?? "";
    const previewLength = state.source?.bytes && state.source.highLineCount
      ? codecPreviewLength(fullOutput, 64 * 1024, 1000)
      : fullOutput.length;
    const truncated = previewLength < fullOutput.length;
    output.textContent = truncated
      ? `${fullOutput.slice(0, previewLength)}…`
      : fullOutput;
    output.dataset.previewTruncated = String(truncated);
    output.hidden = !result;
    byId(`codec-${direction}-note`).textContent = [
      note,
      truncated ? [message("tabFullTextPartial"), message("toolCopyAll"), message("toolDownloadShort")].join(" · ") : "",
    ].filter(Boolean).join(" · ");
    byId(`codec-${direction}-copy`).disabled = !result || Boolean(result.binary);
    byId(`codec-${direction}-download`).disabled = !result;

    const labels = [message(state.codecType.labelKey)];
    if (result?.binary) {
      labels.push(
        result.metadata.mime,
        `${result.metadata.bytes.toLocaleString()} ${message("toolCodecByteUnit")}`,
      );
    } else if (result) {
      labels.push(
        message("toolCodecCharacterCount").replace(
          "{count}",
          result.output.length.toLocaleString(),
        ),
      );
    } else if (direction === "decode" && state.codecType.decode) {
      labels.push(message("toolDecode"));
    }
    pane.querySelector(".browser-toolbox-codec-result-meta").textContent = labels.join(" · ");
  }

  async function runCodecDirection(mode, input, size, file) {
    if (!mode) return { note: message("toolCodecMd5Hint") };
    if (input === null) {
      return { note: message(mode === "dataUrlDecode" ? "toolCodecFileDecodeHint" : "toolCodecUseText") };
    }
    // Data URL 的包装文本较大，解码可接收本工具生成的完整包装。
    const limit = mode === "dataUrlDecode"
      ? runtime.MAX_RENDER_BYTES
      : Math.min(descriptor.maxInputBytes, runtime.MAX_RENDER_BYTES);
    if (size > limit) return { note: message("toolCodecInputTooLarge") };
    try {
      const result = await implementation.run({ input, options: { mode, file } });
      return { result, note: result.binary ? message("toolCodecBinaryResult") : "" };
    } catch (error) {
      return { note: error.message || message("toolInvalid") };
    }
  }

  async function runCodec(revision) {
    // 文本框会把 CRLF 改成 LF。用户首次编辑前，展示和计算分别使用文本框与原始输入。
    const source = state.source;
    const input = source ? source.text : byId("tool-input").value;
    const file = source?.bytes ? source : null;
    const byteMode = ["base64", "binary", "octal", "decimal", "dataUrl", "md5"]
      .includes(state.codecType.id);
    const size = file?.bytes.length ?? runtime.byteLength(input);
    byId("codec-input-count").textContent = message("toolCodecInputCount").replace(
      "{count}",
      size.toLocaleString(),
    );
    const { encode, decode } = state.codecType;
    if (!input && !file) {
      clearResult();
      return;
    }
    const [encoded, decoded] = await Promise.all([
      runCodecDirection(encode, input ?? (file && byteMode ? "" : null), size, file),
      runCodecDirection(decode, input, size),
    ]);
    if (revision !== state.inputRevision) return;
    renderCodecResult("encode", encoded);
    renderCodecResult("decode", decoded);
    const converted = Boolean(encoded.result || decoded.result);
    if (!state.fileError) setStatus(message(converted ? "toolCodecAutoConverted" : "toolInvalid"), !converted);
  }

  async function copyCodecResult(direction) {
    const result = state.codecResults[direction];
    if (!result || result.binary) return;
    const success = await runtime.copyText(result.output, { signal });
    if (signal?.aborted) return;
    if (result === state.codecResults[direction]) {
      const truncated = byId(`codec-${direction}-result`).querySelector("pre").dataset.previewTruncated === "true";
      setStatus(success ? message("toolCopied") : truncated
        ? `${message("markdownLinksCopyFailed")} · ${message("toolDownloadShort")}`
        : message("toolCopyUnavailable"), !success);
    }
  }

  function downloadCodecResult(direction) {
    const result = state.codecResults[direction];
    if (!result) return;
    if (result.download) {
      const { bytes, filename, mime } = result.download;
      runtime.downloadBytes(bytes, filename, mime);
    } else {
      runtime.downloadText(result.output, `browser-toolbox-codec-${direction}.txt`);
    }
    setStatus(message("toolDownloaded"));
  }

  const fileRead = runtime.createFileRead();
  const state = {
    originalSource: null,
    source: null,
    codecType: CODEC_TYPES[0],
    codecResults: { encode: null, decode: null },
    // 文件被拒后，旧输入的防抖结果或交接回执不能覆盖错误及其后的复制反馈。
    fileError: false,
    running: false,
    autoRunTimer: null,
    autoRunPending: false,
    inputRevision: 0,
  };
  signal?.addEventListener("abort", () => {
    clearTimeout(state.autoRunTimer);
    state.autoRunTimer = null;
    state.autoRunPending = false;
    state.inputRevision++;
    fileRead.finish();
    state.originalSource = null;
    state.source = null;
    state.codecResults = { encode: null, decode: null };
    const input = byId("tool-input");
    if (input) input.value = "";
  }, { once: true });

  function clearResult() {
    renderCodecResult("encode");
    renderCodecResult("decode", {
      note: state.codecType.decode ? "" : message("toolCodecMd5Hint"),
    });
    if (!state.fileError) setStatus(message("toolReady"));
  }

  function scheduleAutoRun() {
    if (signal?.aborted) return;
    if (state.autoRunTimer) globalThis.clearTimeout(state.autoRunTimer);
    state.autoRunTimer = globalThis.setTimeout(() => {
      state.autoRunTimer = null;
      run(true);
    }, 220);
  }

  async function run(automatic = false) {
    if (signal?.aborted) return;
    if (state.running) {
      if (automatic) state.autoRunPending = true;
      return;
    }
    if (!automatic) state.fileError = false;
    state.running = true;
    if (state.autoRunTimer) {
      globalThis.clearTimeout(state.autoRunTimer);
      state.autoRunTimer = null;
    }
    const revision = state.inputRevision;
    byId("tool-run").disabled = true;
    try {
      await runCodec(revision);
    } catch (error) {
      if (revision === state.inputRevision) {
        clearResult();
        if (!state.fileError) setStatus(error.message || message("toolInvalid"), true);
      }
    } finally {
      state.running = false;
      byId("tool-run").disabled = false;
      if (!signal?.aborted && (state.autoRunPending || revision !== state.inputRevision)) {
        state.autoRunPending = false;
        scheduleAutoRun();
      }
    }
  }

  async function restoreInput() {
    fileRead.finish();
    state.fileError = false;
    const original = state.originalSource;
    showSource(original ?? {
      text: JSON.stringify(
        {
          app: message("browserToolbox"),
          mode: "Base64 · UTF-8",
          url: `/search?q=${message("toolCodecTransform")}&lang=${document.documentElement.lang}`,
          emoji: "⚡",
        },
        null,
        2,
      ),
    });
    state.inputRevision++;
    if (original?.asDataUrl) {
      state.codecType = ADVANCED_CODEC_TYPES.find((type) => type.id === "dataUrl");
    } else if (!original) {
      state.codecType = CODEC_TYPES[0];
    }
    markCodecSelection();
    clearResult();
    await run(true);
  }

  async function loadFile(file) {
    if (!file) return;
    const asDataUrl = state.codecType.id === "dataUrl";
    const fileLimit = asDataUrl
      ? runtime.MAX_RENDER_BYTES
      : Math.min(descriptor.maxInputBytes, runtime.MAX_RENDER_BYTES);
    if (file.size > fileLimit) {
      fileRead.finish();
      state.fileError = true;
      setStatus(message("toolFileTooLarge"), true);
      return;
    }
    // 换格式只作废计算结果，原文件仍按最新格式转换。编辑、还原或新文件才取消本次读取。
    state.fileError = false;
    const request = fileRead.start();
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (_) {
      if (request !== fileRead.pending) return;
      fileRead.finish(request);
      state.fileError = true;
      setStatus(message("toolWorkbenchFileError"), true);
      return;
    }
    if (request !== fileRead.pending) return;
    fileRead.finish(request);
    let text = null;
    const mime = file.type.toLowerCase().split(";")[0];
    const textType = mime
      ? /^text\//.test(mime) ||
        /^application\/(?:x-)?(?:json|xml|javascript|yaml|toml|sql|sh|shellscript|ndjson)$/.test(mime) ||
        /^[^/]+\/[^/]+\+(?:json|xml)$/.test(mime)
      : /\.(?:txt|json|xml|css|[cm]?js|java|csv|tsv|md|ya?ml|toml|ini|log|html?|svg)$/i.test(file.name);
    if (textType) {
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        // 识别二进制数据时必须检查制表与换行之外的控制字符。
        // deno-lint-ignore no-control-regex
        if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(decoded)) text = decoded;
      } catch (_) {
        // 无法确认为 UTF-8 文本时保留原始字节，不交给文本转换。
      }
    }
    // 超限文件或极高行数只展示文件信息，转换仍使用原始文件。
    const highLineCount = text !== null &&
      codecPreviewLength(text, Number.POSITIVE_INFINITY, CODEC_FILE_LINE_LIMIT) < text.length;
    const previewable = text !== null && !highLineCount &&
      bytes.length <= Math.min(descriptor.maxInputBytes, runtime.MAX_RENDER_BYTES);
    state.originalSource = { bytes, text, mime: file.type, name: file.name, asDataUrl, previewable, highLineCount };
    showSource(state.originalSource);
    state.inputRevision++;
    updateCodecFileSource();
    updateCodecRestoreLabel();
    clearResult();
    setStatus(`${message("toolFileLoaded")}: ${file.name}`);
    await run(true);
  }

  function updateFileName(name = "") {
    const label = byId("tool-file-name");
    if (!label) return;
    label.textContent = name || message("toolFileNone");
    label.hidden = !name;
  }

  async function setup() {
    setIcon("tool-restore-icon", "restore");
    buildCodecLayout();
    buildCodecControls();
    byId("tool-run").addEventListener("click", () => run());
    byId("tool-restore").addEventListener("click", restoreInput);
    byId("tool-file-trigger").addEventListener("click", () => byId("tool-file").click());
    byId("tool-file").addEventListener("change", (event) => {
      loadFile(event.target.files?.[0]).catch((error) => setStatus(error.message, true));
      event.target.value = "";
    });
    let edited = false;
    byId("tool-input").addEventListener("input", () => {
      edited = true;
      fileRead.finish();
      state.fileError = false;
      state.inputRevision++;
      state.source = null;
      updateFileName();
      updateCodecFileSource();
      clearResult();
      scheduleAutoRun();
    });

    // 公用占位表单在语言和主题加载期间不可操作。编码工具继续使用它，绑定控件后才开放输入。
    root.querySelector("main[data-tool-page]").removeAttribute("inert");
    let tokenInvalid = false, acknowledge = false;
    if (typeof initialInput === "string") {
      state.originalSource = { text: initialInput };
      showSource(state.originalSource);
    }
    updateCodecRestoreLabel();
    if (typeof initialInput !== "string" && params.get("inputToken")) {
      // 切换编码格式会改变计算版本，但没有替换原文。浏览器恢复的非空文本则需要保留。
      const keepLocalInput = () => {
        if (signal?.aborted || edited || state.source) return true;
        if (!byId("tool-input").value) return false;
        scheduleAutoRun();
        return true;
      };
      let consumed;
      try {
        consumed = await (consume ? consume() : consumeInput(params, descriptor.id));
      } catch (error) {
        if (keepLocalInput() || fileRead.pending) return;
        throw error;
      }
      tokenInvalid = !consumed || consumed.toolId !== descriptor.id;
      while (!tokenInvalid && fileRead.pending && !keepLocalInput()) await fileRead.pending;
      if (keepLocalInput() || fileRead.pending) return;
      if (!tokenInvalid) {
        if (consumed.input) {
          state.originalSource = { text: consumed.input };
          showSource(state.originalSource);
          updateCodecRestoreLabel();
        }
        acknowledge = true;
      }
    }
    const revision = state.inputRevision;
    // 确认在途时仍能使用第一份计算结果。之后的格式变更或编辑由各自的监听器负责刷新。
    if (acknowledge) await Promise.all([run(true), acknowledgeInput(params)]);
    else await run(true);
    if (signal?.aborted || revision !== state.inputRevision || fileRead.pending) return;
    if (state.fileError) return;
    if (tokenInvalid) setStatus(message("toolTokenInvalid"));
    const notice = params.get("notice");
    if (notice) {
      const { selectionNoticeKey } = await import("./studio/shared/handoff/index.js");
      const key = selectionNoticeKey(notice);
      if (key && !signal?.aborted && revision === state.inputRevision) setStatus(message(key));
    }
  }

  return setup();
}

const SELECTION_TOOLS = new Set(["json.format", "codec.transform", "time.convert", "text.diff"]);
const SELECTION_STYLES = [
  "pages/theme_tokens.css",
  "pages/options.css",
  "pages/tools/tools.css",
  "pages/tools/workbench.css",
  "pages/tools/time_workspace.css",
];
let selectionWorkbench = null;

async function loadSelectionDependencies() {
  if (!globalThis.BrowserToolboxToolContract) await import("../../lib/browser_toolbox/tools/tool_contract.js");
  if (!globalThis.BrowserToolboxToolRegistry) await import("../../lib/browser_toolbox/tools/tool_registry.js");
  if (!globalThis.BrowserToolboxToolIcons) await import("../../lib/browser_toolbox/tools/tool_icons.js");
  if (!globalThis.BrowserToolboxDocumentFormatters) await import("../../lib/browser_toolbox/tools/document_formatters.js");
  if (!globalThis.BrowserToolboxToolRuntime) await import("./tool_runtime.js");
  if (!globalThis.BrowserToolboxJsonTool) await import("./json_tool.js");
  if (!globalThis.BrowserToolboxDiffTool) await import("./diff_tool.js");
  if (!globalThis.BrowserToolboxCodecTool) await import("./codec_tool.js");
  if (!globalThis.BrowserToolboxTimeTool) await import("./time_tool.js");
  if (!globalThis.BrowserToolboxToolLoader) await import("./tool_loader.js");
  registry = globalThis.BrowserToolboxToolRegistry;
  runtime = globalThis.BrowserToolboxToolRuntime;
}

function selectionCurrent(session) {
  try { return selectionWorkbench === session && !session.controller.signal.aborted && session.isCurrent() === true; }
  catch (_) { return false; }
}

function disposeSelectionWorkbench(session) {
  if (!session || session.disposed) return;
  session.disposed = true;
  session.controller.abort();
  for (const input of session.root?.querySelectorAll("input, textarea") || []) input.value = "";
  session.root?.remove();
  for (const link of session.styles) link.remove();
  if (selectionWorkbench !== session) return;
  selectionWorkbench = null;
  for (const name of session.addedClasses) document.body.classList.remove(name);
  if (session.previousToolId == null) document.body.removeAttribute("data-tool-id");
  else document.body.setAttribute("data-tool-id", session.previousToolId);
  document.title = session.previousTitle;
}

export function unmountSelectionWorkbench() {
  disposeSelectionWorkbench(selectionWorkbench);
}

function loadSelectionStyle(session, file) {
  return new Promise((resolve, reject) => {
    const link = document.createElement("link");
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      session.controller.signal.removeEventListener("abort", aborted);
      ok ? resolve() : reject(new Error("STYLE_UNAVAILABLE"));
    };
    const aborted = () => finish(false);
    const timer = setTimeout(() => finish(false), 5000);
    link.rel = "stylesheet";
    link.href = chrome.runtime.getURL(file);
    link.onload = () => finish(true);
    link.onerror = () => finish(false);
    session.controller.signal.addEventListener("abort", aborted, { once: true });
    session.styles.push(link);
    document.head.append(link);
  });
}

export async function mountSelectionWorkbench({ toolId, input, isCurrent } = {}) {
  const ownPage = globalThis.location?.href.split(/[?#]/)[0] ===
    chrome.runtime.getURL("pages/smart_selection_page.html");
  if (!ownPage || globalThis.window.top === globalThis.window || chrome.extension?.inIncognitoContext !== true ||
    globalThis.BrowserToolboxUIAuthorization?.session?.component !== "smartSelection" ||
    typeof isCurrent !== "function" || typeof input !== "string" || !input ||
    input.length > 64 * 1024 || new TextEncoder().encode(input).byteLength > 64 * 1024 ||
    !SELECTION_TOOLS.has(toolId)) return false;
  try { if (isCurrent() !== true) return false; } catch (_) { return false; }
  unmountSelectionWorkbench();
  const session = selectionWorkbench = { controller: new AbortController(), isCurrent, styles: [], root: null,
    addedClasses: [], previousToolId: document.body.getAttribute("data-tool-id"), previousTitle: document.title };
  const current = () => selectionCurrent(session);
  try {
    await loadSelectionDependencies();
    if (!current()) throw new Error("CANCELLED");
    const descriptor = registry.get(toolId);
    if (!descriptor?.allowedSources.includes("selection") || descriptor.inputMode === "none") {
      throw new Error("INVALID_OPTIONS");
    }
    // deno-fmt-ignore
    const response = await fetch(chrome.runtime.getURL("pages/tools/index.html"), { signal: session.controller.signal });
    if (!response.ok) throw new Error("TEMPLATE_UNAVAILABLE");
    const source = new DOMParser().parseFromString(await response.text(), "text/html");
    if (!current()) throw new Error("CANCELLED");
    const main = source.querySelector("main[data-tool-page]");
    const workbench = source.querySelector("#tool-workbench-template");
    const time = source.querySelector("#time-workspace-template");
    if (!main || !workbench?.content || !time?.content ||
      main.querySelector("script, iframe, object, embed") ||
      workbench.content.querySelector("script, iframe, object, embed") ||
      time.content.querySelector("script, iframe, object, embed")) throw new Error("INVALID_TEMPLATE");
    const root = session.root = document.createElement("section");
    root.className = "smart-selection-workbench";
    root.hidden = true;
    root.append(document.importNode(main, true), document.importNode(workbench, true), document.importNode(time, true));
    document.body.append(root);
    for (const name of toolId === "codec.transform"
      ? ["browser-toolbox-tools-document", "browser-toolbox-tool-is-codec"] : ["tool-workbench-document"]) {
      if (!document.body.classList.contains(name)) {
        document.body.classList.add(name);
        session.addedClasses.push(name);
      }
    }
    document.body.dataset.toolId = toolId;
    await Promise.all(SELECTION_STYLES.map((file) => loadSelectionStyle(session, file)));
    if (!current()) throw new Error("CANCELLED");
    const params = new URLSearchParams({ source: "selection", notice: "" });
    const implementation = globalThis.BrowserToolboxToolLoader.load(toolId);
    if (toolId === "codec.transform") {
      globalThis.BrowserToolboxI18n.apply(root);
      await mountCodec(descriptor, implementation, params, { root, initialInput: input, signal: session.controller.signal });
    } else {
      const { mountWorkbench } = await import("./workbench.js");
      if (!current()) throw new Error("CANCELLED");
      await mountWorkbench(descriptor, implementation, params, () => null, () => {},
        { root, initialInput: input, signal: session.controller.signal, isCurrent: current });
    }
    if (!current()) throw new Error("CANCELLED");
    const renderedInput = root.querySelector(toolId === "time.convert" ? "#time-input" : "#tool-input");
    const expected = input.replace(/\r\n?/g, "\n");
    if (!renderedInput || renderedInput.value !== expected) throw new Error("INPUT_UNAVAILABLE");
    // 无痕内嵌页面不能导航到扩展顶层；保留工具栏文字，避免产生失效跳转。
    const link = root.querySelector(".workbench-breadcrumb a");
    if (link) { link.removeAttribute("href"); link.setAttribute("aria-disabled", "true"); }
    root.hidden = false;
    renderedInput.focus({ preventScroll: true });
    if (!current()) throw new Error("CANCELLED");
    return true;
  } catch (_) {
    disposeSelectionWorkbench(session);
    return false;
  }
}

function clearInputToken() {
  const url = new URL(document.location.href);
  url.searchParams.delete("inputToken");
  try {
    document.defaultView.history.replaceState(null, "", url.href);
  } catch (error) {
    // 不透明来源可能拒绝更改历史。票据已经失效，此时不能用重载丢掉用户输入。
    if (error.name !== "SecurityError") throw error;
  }
}

async function init() {
  await globalThis.BrowserToolboxI18n.applyStoredLocale(document);
  await globalThis.BrowserToolboxTheme.applyStoredTheme(document);
  globalThis.BrowserToolboxTheme.watchTheme(document);
  const params = new URLSearchParams(location.search);
  const api = await import("./studio/shared/handoff/index.js");
  const route = api.validateLaunch(params);
  const token = params.has("inputToken");
  let claimed = false;
  const consume = () => {
    claimed = true;
    return consumeInput(params, params.get("tool"));
  };
  const acknowledge = () => acknowledgeInput(params);
  try {
    if (!route.ok || !registry.isActive(route.toolId) ||
      token && !params.get("inputToken")) {
      if (token) await consume().catch(() => null);
      throw new Error(message(token ? "toolTokenInvalid" : api.handoffMessageKey(route.code)));
    }
    const descriptor = registry.get(route.toolId);
    const implementation = globalThis.BrowserToolboxToolLoader.load(descriptor.id);
    if (implementation.studio || ["json.format", "page.markdown"].includes(descriptor.id)) {
      const { createHost } = await import("./studio/shared/host.js");
      const host = createHost(api);
      const clean = new URLSearchParams(params);
      clean.delete("inputToken");
      await host.open(descriptor.id, false, { params: implementation.studio ? clean : params, consume, acknowledge, token });
    } else {
      if (descriptor.id === "codec.transform") await mountCodec(descriptor, implementation, params, { consume });
      else {
        const { mountWorkbench } = await import("./workbench.js");
        await mountWorkbench(descriptor, implementation, params, consume, acknowledge);
      }
      const link = document.querySelector(".workbench-breadcrumb a[href]");
      link?.addEventListener("click", async (event) => {
        if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const { directory, openSeparate } = await import("./studio/shared/directory.js");
        try {
          const id = await directory({ status: (text) => byId("tool-status").textContent = text });
          if (id) openSeparate(id);
        } catch {
          byId("tool-status").textContent = message("studioSharedUnavailable");
        }
      });
    }
  } finally {
    // 旧双侧对比的回执校验完整地址。回执完成或领取失败后清除票据，不产生新历史项。
    if (token) {
      if (!claimed) await consume().catch(() => null);
      clearInputToken();
      params.delete("inputToken");
    }
  }
  document.body.dataset.toolReady = "true";
}

if (isTopLevelToolPage) document.addEventListener("DOMContentLoaded", () =>
  init().catch((error) => {
    const status = byId("tool-status") ?? document.createElement("p");
    if (!status.isConnected) document.body.prepend(status);
    status.textContent = error.code ? message("studioSharedUnavailable") : error.message;
    const placeholder = document.querySelector("main[data-tool-page][inert]");
    if (placeholder) {
      // 初始语言或主题失败时，仍要让键盘和辅助技术能读到错误并重试。
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = chrome.i18n.getMessage("command_reload");
      retry.setAttribute("aria-describedby", status.id);
      retry.addEventListener("click", () => location.reload());
      status.setAttribute("role", "alert");
      placeholder.before(status, retry);
      placeholder.hidden = true;
    }
  }));
