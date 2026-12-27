// SPDX-License-Identifier: GPL-3.0-or-later
// 只在面板打开后读取当前文档中已加载的图片。预览和导出均使用原节点的像素。
(function () {
  if (globalThis.BrowserToolboxPageImages) return;

  const PAGE_SIZE = 12, MAX_IMAGES = 300, MAX_SCAN = 3000;
  const MIB = 1024 * 1024;
  const MAX_SIDE = 8192, MAX_PIXELS = 16 * MIB, MAX_BATCH_PIXELS = 96 * MIB;
  const MAX_PNG = 32 * MIB, MAX_TOTAL = 64 * MIB;

  // 只推断用于筛选的格式。文件扩展名和网页提供的 MIME 均不决定导出的内容或文件名。
  function formatOf(hint) {
    if (/^(?:jpe?g|jfif)$/i.test(hint)) return "JPEG";
    if (/^(?:svg|svg\+xml)$/i.test(hint)) return "SVG";
    if (/^(?:ico|x-icon|vnd\.microsoft\.icon)$/i.test(hint)) return "ICO";
    return /^(?:png|apng|gif|webp|avif|bmp|jxl|heic|heif)$/i.test(hint) ? hint.toUpperCase() : "";
  }

  // 复制只允许同源、无参数的普通静态路径。拒绝转义、疑似签名、会话字段和长标识，
  // 不尝试删掉其中一部分再拼接新链接，避免泄露或复制出指向另一资源的地址。
  function canCopy(url, origin) {
    if (
      url.origin !== origin || url.username || url.password ||
      url.href !== origin + url.pathname || url.pathname.length > 512
    ) return false;
    return url.pathname.slice(1).split("/").every((part) =>
      /^[a-z\d][a-z\d_.-]{0,63}$/i.test(part) &&
      !/(?:token|secret|passw|auth|session|credential|private|signed|signature|bearer|callback|login|accesskey|apikey|keypair|csrf)/i
        .test(
          part.replace(/[._-]/g, ""),
        ) &&
      !/(?:^|[_.-])(?:sid|sess|sig|key|code|state|policy|access|jwt|sso|gh[pousr]|sk|xox[baprs])(?:[_.-]|$)|eyJ[\w-]*\.|[a-z\d_-]{24}|[a-f\d]{16}/i
        .test(part)
    );
  }

  function sourceInfo(source, image, origin) {
    if (/^data:/i.test(source)) {
      const mime = /^data:image\/([a-z\d.+-]+)[;,]/i.exec(source.slice(0, 100));
      return mime && { format: formatOf(mime[1]), site: "", copy: false };
    }
    try {
      const url = new URL(source);
      if (url.protocol === "blob:" && url.origin === origin) {
        return { format: "", site: "", copy: false };
      }
      if (!/^https?:$/.test(url.protocol)) return null;
      const format = formatOf(/\.([a-z\d]+)$/i.exec(url.pathname)?.[1] || "");
      return {
        format,
        site: url.host,
        copy: !!format && source === url.href && canCopy(url, origin),
        restricted: url.origin !== origin && image.crossOrigin == null,
      };
    } catch (_) {
      return null;
    }
  }

  function verifySource(item, doc) {
    const { image } = item;
    if (
      image.getRootNode() === doc && image.isConnected && image.complete &&
      image.naturalWidth === item.width && image.naturalHeight === item.height &&
      image.crossOrigin === item.cors && (image.currentSrc || image.src) === item.source
    ) return true;
    item.problem = "pageImagesChanged";
    return false;
  }

  function scan(doc, probe) {
    const images = doc.getElementsByTagName("img");
    const bySource = new Map();
    let limited = images.length > MAX_SCAN, remaining = 12 * MIB;
    for (let i = 0; i < Math.min(images.length, MAX_SCAN); i++) {
      const image = images[i];
      if (!(image instanceof doc.defaultView.HTMLImageElement) || !image.complete) continue;
      const width = image.naturalWidth, height = image.naturalHeight;
      if (!width || !height) continue;
      const source = image.currentSrc || image.src;
      if (!source) continue;
      if (source.length > (/^data:/i.test(source) ? 4 * MIB : 8192)) {
        limited = true;
        continue;
      }
      const previous = bySource.get(source);
      if (!previous && (bySource.size >= MAX_IMAGES || source.length > remaining)) {
        limited = true;
        continue;
      }
      // 同一地址可能由不同跨源模式加载。仅扫描时择优，选中后绝不自动换用其他节点。
      if (previous && readable(probe, previous) && canZip(previous)) continue;
      const info = sourceInfo(source, image, doc.location.origin);
      if (!info) continue;
      const item = {
        ...info,
        source,
        image,
        cors: image.crossOrigin,
        width,
        height,
        number: previous?.number ?? bySource.size + 1,
        tooLarge: width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS,
      };
      if (previous) {
        if (hasLink(previous) && !canZip(item)) continue;
        if (!readable(probe, item)) continue;
      } else remaining -= source.length;
      bySource.set(source, item);
    }
    return { items: [...bySource.values()], limited };
  }

  const canZip = (item) => !item.problem && !item.restricted && !item.tooLarge;
  const hasLink = (item) => !item.problem && !item.restricted && item.copy;
  const selectable = (item) => canZip(item) || hasLink(item);

  function draw(canvas, item, scale) {
    canvas.width = Math.max(1, Math.round(item.width * scale));
    canvas.height = Math.max(1, Math.round(item.height * scale));
    const context = canvas.getContext("2d", {
      willReadFrequently: canvas.width === 1 && canvas.height === 1,
    });
    context.drawImage(item.image, 0, 0, canvas.width, canvas.height);
    return context;
  }

  function preview(canvas, item, scale = Math.min(1, 256 / item.width, 176 / item.height)) {
    if (item.problem || !verifySource(item, canvas.ownerDocument)) return;
    try {
      const context = draw(canvas, item, scale);
      // 跨源画布可以显示。重定向等情况不能由网址判断，浏览器拒绝读取时只保留缩略图。
      if (!item.restricted) {
        context.getImageData(0, 0, 1, 1);
        item.verified = true;
      }
    } catch (error) {
      if (error?.name === "SecurityError") item.restricted = true;
      else item.problem = "pageImagesUnavailable";
    }
  }

  // 未翻到的页不生成缩略图，只在去重、全选或导出时复用一张单像素画布验证。
  // 重置尺寸将清空像素和画布的跨源状态。实际导出不沿用先前的读取结果。
  function readable(probe, item, recheck = false) {
    if (!selectable(item)) return false;
    if (!recheck && item.verified) return verifySource(item, probe.ownerDocument);
    preview(probe, item, 1 / Math.max(item.width, item.height));
    probe.width = probe.height = 0;
    return selectable(item) && item.verified;
  }

  function encode(canvas, signal) {
    // 浏览器不能中途取消 toBlob。关闭时先释放等待者和画布，忽略迟到的编码回调。
    return new Promise((resolve) => {
      const cancel = () => resolve(null);
      signal.addEventListener("abort", cancel, { once: true });
      function finish(blob) {
        signal.removeEventListener("abort", cancel);
        resolve(blob);
      }
      try {
        canvas.toBlob(finish, "image/png");
      } catch (_) {
        finish(null);
      }
    });
  }

  async function pngBytes(doc, item, remaining, signal, active) {
    const canvas = doc.createElement("canvas");
    try {
      draw(canvas, item, 1);
      const blob = await encode(canvas, signal);
      if (
        !active() || !blob || blob.type !== "image/png" || !blob.size ||
        blob.size > Math.min(remaining, MAX_PNG) || !verifySource(item, doc)
      ) return null;
      return new Uint8Array(await blob.arrayBuffer());
    } catch (_) {
      return null;
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  const styles = `
    #page-images .image-filters, #page-images-grid {
      display:grid; grid-template-columns:repeat(auto-fill,minmax(min(124px,100%),1fr)); gap:8px;
    }
    #page-images-toggle::after { content:""; display:inline-block; margin-inline-start:8px;
      width:6px; height:6px; border:solid currentColor; border-width:0 2px 2px 0;
      transform:translateY(-2px) rotate(45deg); }
    #page-images-toggle[aria-expanded=true]::after { transform:rotate(225deg); }
    #page-images .image-filters label { display:grid; align-content:end; gap:4px; font-size:12px; }
    #page-images .image-filters :is(input,select) { width:100%; font-size:13px; }
    #page-images .image-tools { justify-content:space-between; }
    #page-images input[type=checkbox] { width:16px; height:16px; flex:none; margin:0; }
    #page-images label:has(input:enabled) { cursor:pointer; }
    #page-images .image-card { display:flex; flex-direction:column; align-items:stretch;
      border:1px solid var(--bt-border); border-radius:9px; padding:7px; gap:4px; font-size:12px; }
    #page-images .image-card:has(:checked) {
      border-color:var(--bt-accent); background:var(--bt-accent-soft);
    }
    #page-images .image-card:focus-within { outline:2px solid var(--bt-accent); outline-offset:1px; }
    #page-images .image-card .row { justify-content:space-between; gap:4px; }
    #page-images .image-thumb { display:grid; place-items:center; height:88px; overflow:hidden;
      border-radius:5px; color:var(--bt-muted); background-color:var(--bt-surface-subtle);
      background-image:conic-gradient(var(--bt-surface-card) 25%, transparent 0 50%,
        var(--bt-surface-card) 0 75%, transparent 0); background-size:16px 16px; }
    #page-images canvas { display:block; width:100%; height:88px; object-fit:contain; }
    #page-images .image-source { display:flex; align-items:center; gap:5px; }
    #page-images .image-format { flex:none; padding:1px 4px; border-radius:4px;
      background:var(--bt-surface-subtle); font-size:11px; font-weight:600; max-width:65%; }
    #page-images .image-site, #page-images .image-format {
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
    }
    #page-images .image-navigation { justify-content:center; }
    #page-images [role=status]:empty { display:none; }
    #page-images [role=status] { padding:7px 9px; background:var(--bt-surface-subtle);
      border-radius:6px; color:var(--bt-text); }
    #page-images [role=status].error { color:var(--bt-danger); }
    #page-images button[aria-disabled=true] { cursor:progress; opacity:.7; }
    @media (forced-colors:active) {
      #page-images .image-card:has(:checked), #page-images .image-card:focus-within {
        outline:2px solid Highlight;
      }
    }
  `;

  function open({ root, host, message, close, signal }) {
    if (signal.aborted || root.querySelector("#page-images")) return;
    const doc = root.ownerDocument, view = doc.defaultView, pageUrl = doc.location.href;
    const probe = doc.createElement("canvas");
    let items = [], matches = [], page = 0, busy = false;
    const selection = new Set(), cards = new Map();
    let downloadUrl = null, releaseTimer = null;

    function node(tag, text = "", className = "") {
      const el = doc.createElement(tag);
      if (text) el.textContent = text;
      if (className) el.className = className;
      return el;
    }
    function control(tag, id, text) {
      const el = node(tag, text);
      el.id = "page-images-" + id;
      if (tag === "button") el.type = "button";
      return el;
    }
    function field(id, caption, type) {
      const el = control(type === "number" ? "input" : "select", id);
      if (type === "number") {
        el.type = type;
        el.min = "0";
        el.step = "1";
        el.placeholder = "0";
        el.inputMode = "numeric";
      }
      const label = node("label", caption);
      label.append(el);
      filters.append(label);
      return el;
    }
    function row(...children) {
      const group = node("div", "", "row");
      group.append(...children);
      return group;
    }

    const style = node("style", styles);
    const panel = node("section", "", "stack");
    panel.id = "page-images";
    const filters = node("div", "", "image-filters");
    filters.id = "page-images-filters";
    const toggle = control("button", "toggle", message("pageImagesPickerFilters"));
    toggle.setAttribute("aria-controls", filters.id);
    const narrow = view.matchMedia?.("(max-width: 420px)");
    function expandFilters(expanded) {
      filters.hidden = !expanded;
      toggle.setAttribute("aria-expanded", String(expanded));
    }
    function adaptFilters() {
      // 跨越断点时保留正在编辑的筛选项，避免键盘焦点落在隐藏控件上。
      const focused = root.getRootNode().activeElement;
      toggle.hidden = !narrow?.matches;
      toggle.disabled = toggle.hidden || busy;
      expandFilters(toggle.hidden || filters.contains(focused));
      if (toggle.hidden && focused === toggle) width.focus();
    }
    const width = field("width", message("pageImagesWidth"), "number");
    const height = field("height", message("pageImagesHeight"), "number");
    const format = field("format", message("pageImagesFormat"));
    const site = field("site", message("pageImagesSite"));
    const all = control("input", "all");
    all.type = "checkbox";
    const allLabel = node("label");
    allLabel.append(all, message("pageImagesAll"));
    const summary = control("span", "summary");
    summary.className = "muted";
    summary.setAttribute("aria-live", "polite");
    const reset = control("button", "reset", message("pageImagesReset"));
    const refresh = control("button", "refresh", message("pageImagesRefresh"));
    const tools = row(row(allLabel, summary), row(reset, refresh));
    tools.classList.add("image-tools");
    const zip = control("button", "zip");
    zip.className = "primary";
    const png = control("button", "png", message("pageImagesPickerDownloadPng"));
    const copy = control("button", "copy");
    const info = node("p", message("pageImagesInfo"), "muted");
    const limited = node("p", message("pageImagesLimited"), "muted");
    const status = control("p", "status");
    status.setAttribute("role", "status");
    const empty = node("p", "", "muted");
    const grid = control("div", "grid");
    grid.tabIndex = -1;
    grid.setAttribute("role", "group");
    grid.setAttribute("aria-labelledby", summary.id);
    const prev = control("button", "prev", message("pageImagesPrev"));
    const next = control("button", "next", message("pageImagesNext"));
    const position = node("span", "", "muted");
    position.setAttribute("aria-live", "polite");
    const navigation = row(prev, position, next);
    navigation.classList.add("image-navigation");
    const actions = row(zip, png, copy);
    panel.append(toggle, filters, tools, actions, info, limited, status, empty, grid, navigation);
    root.append(style, panel);
    adaptFilters();
    narrow?.addEventListener("change", adaptFilters, { signal });
    toggle.addEventListener("click", () => expandFilters(filters.hidden), { signal });

    function notice(text = "", error = false) {
      status.textContent = text;
      status.className = error ? "error" : "";
    }

    function updateSelection() {
      const available = matches.filter(selectable).length;
      all.disabled = !available;
      all.checked = available > 0 && selection.size === available;
      all.indeterminate = selection.size > 0 && !all.checked;
      for (const [checkbox, item] of cards) checkbox.checked = selection.has(item);
      summary.textContent = message("pageImagesSummary", {
        matches: matches.length,
        total: items.length,
        count: selection.size,
      });
      const selected = [...selection];
      const pngCount = selected.filter(canZip).length, linkCount = selected.filter(hasLink).length;
      zip.disabled = !pngCount;
      png.disabled = selected.length !== 1 || pngCount !== 1;
      copy.disabled = !linkCount;
      zip.textContent = message("pageImagesZip", { count: pngCount });
      copy.textContent = message("pageImagesCopy", { count: linkCount });
    }

    function reconcileSelection() {
      for (const item of selection) if (!selectable(item)) selection.delete(item);
      // 仅当可用性变化时重建当前页，让可见标记、朗读标签和按钮计数一致。
      for (const [checkbox, item] of cards) {
        if (!checkbox.disabled && !selectable(item)) return showPage(page);
      }
      updateSelection();
    }

    function releaseGrid() {
      cards.clear();
      for (const canvas of grid.querySelectorAll("canvas")) canvas.width = canvas.height = 0;
      grid.replaceChildren();
    }

    function modeLabel(item) {
      if (item.problem) return message(item.problem);
      if (item.restricted) return message("pageImagesRestricted");
      if (item.tooLarge) {
        return hasLink(item) ? message("pageImagesLinkOnly") : message("pageImagesTooLarge");
      }
      return hasLink(item) ? message("pageImagesBoth") : message("pageImagesPngOnly");
    }

    function cardFor(item) {
      const card = node("label", "", "image-card");
      const thumb = node("div", "", "image-thumb");
      thumb.setAttribute("aria-hidden", "true");
      const canvas = node("canvas");
      preview(canvas, item);
      if (item.problem) thumb.textContent = message(item.problem);
      else thumb.append(canvas);
      const checkbox = node("input");
      checkbox.type = "checkbox";
      checkbox.disabled = !selectable(item);
      if (checkbox.disabled) selection.delete(item);
      cards.set(checkbox, item);
      const size = item.width + " × " + item.height;
      const kind = item.format || message("pageImagesUnknown");
      const domain = item.site || message("pageImagesLocal");
      const mode = modeLabel(item);
      checkbox.setAttribute(
        "aria-label",
        message("pageImagesChoice", {
          number: item.number,
          description: [size, kind, domain, mode].join(" · "),
        }),
      );
      const origin = node("span", domain, "image-site muted");
      origin.title = domain;
      const source = node("span", "", "image-source");
      source.append(node("span", kind, "image-format"), origin);
      card.append(thumb, row(checkbox, node("strong", size)), source);
      if (!item.problem) card.append(node("span", mode));
      return card;
    }

    function showPage(index, moveFocus = false) {
      if (busy || !active()) return;
      releaseGrid();
      page = index;
      const start = page * PAGE_SIZE;
      for (const item of matches.slice(start, start + PAGE_SIZE)) grid.append(cardFor(item));
      grid.hidden = !matches.length;
      empty.hidden = !!matches.length;
      const pages = Math.ceil(matches.length / PAGE_SIZE);
      navigation.hidden = pages < 2;
      prev.disabled = page === 0;
      next.disabled = page + 1 >= pages;
      position.textContent = message("pageImagesPage", { page: page + 1, pages });
      updateSelection();
      if (moveFocus) (grid.querySelector("input:enabled") || grid).focus();
    }

    function filter() {
      if (busy || !active()) return;
      notice();
      const valid = [width, height].every((input) =>
        input.validity.valid && (!input.value || Number.isSafeInteger(input.valueAsNumber))
      );
      matches = valid
        ? items.filter((item) =>
          item.width >= Number(width.value) && item.height >= Number(height.value) &&
          (!format.value || (item.format || "-") === format.value) &&
          (!site.value || (item.site || "-") === site.value)
        )
        : [];
      // 翻页保留选项。收窄筛选时同时收窄授权范围，不导出已隐藏的选项。
      const visible = new Set(matches);
      for (const item of selection) if (!visible.has(item)) selection.delete(item);
      if (!valid) empty.textContent = message("pageImagesInvalid");
      else if (items.length) empty.textContent = message("pageImagesNoMatch");
      else empty.textContent = message("pageImagesEmpty");
      showPage(0);
    }

    function options(select, field, fallback) {
      select.replaceChildren();
      const add = (value, text) => {
        const option = node("option", text);
        option.value = value;
        select.append(option);
      };
      add("", message("pageImagesAny"));
      const values = new Set(items.map((item) => item[field]));
      for (const value of [...values].sort()) add(value || "-", value || fallback);
    }

    function rescan() {
      if (busy || !active()) return;
      selection.clear();
      const result = scan(doc, probe);
      items = result.items;
      limited.hidden = !result.limited;
      options(format, "format", message("pageImagesUnknown"));
      options(site, "site", message("pageImagesLocal"));
      width.value = height.value = "";
      filter();
    }

    function active() {
      if (signal.aborted) return false;
      if (
        !host.isConnected || host.parentNode !== doc.documentElement ||
        !panel.isConnected || doc !== panel.ownerDocument || view.document !== doc ||
        doc.location?.href !== pageUrl || doc.hidden || doc.prerendering
      ) {
        close();
        return false;
      }
      return true;
    }

    function releaseDownload() {
      if (releaseTimer !== null) view.clearTimeout(releaseTimer);
      if (downloadUrl) view.URL.revokeObjectURL(downloadUrl);
      releaseTimer = downloadUrl = null;
    }

    function save(entries, single) {
      const blob = single
        ? new Blob([entries[0].bytes], { type: "image/png" })
        : new Blob(globalThis.BrowserToolboxZip.writeZip(entries), { type: "application/zip" });
      releaseDownload();
      const anchor = node("a");
      anchor.download = single ? entries[0].path : "images.zip";
      anchor.rel = "noopener noreferrer";
      anchor.referrerPolicy = "no-referrer";
      // 下载节点始终脱离文档，页面脚本不能借冒泡事件读到或替换临时地址。
      downloadUrl = view.URL.createObjectURL(blob);
      try {
        anchor.href = downloadUrl;
        anchor.click();
        releaseTimer = view.setTimeout(releaseDownload, 15000);
      } catch (error) {
        releaseDownload();
        throw error;
      }
    }

    async function download(selected, single = false) {
      if (single && (selected.length !== 1 || !canZip(selected[0]))) return;
      const targets = selected.filter(canZip);
      const ready = [];
      let remaining = MAX_TOTAL, pixels = MAX_BATCH_PIXELS;
      for (const [index, item] of targets.entries()) {
        if (!active()) return;
        notice(message("pageImagesPreparing", { current: index + 1, count: targets.length }));
        const size = item.width * item.height;
        if (size > pixels || !remaining || !readable(probe, item, true)) continue;
        pixels -= size;
        const bytes = await pngBytes(doc, item, remaining, signal, active);
        if (!active()) return;
        if (!bytes || !bytes.length || bytes.length > Math.min(remaining, MAX_PNG)) continue;
        remaining -= bytes.length;
        const path = "image-" + String(item.number).padStart(3, "0") + ".png";
        ready.push({ item, path, bytes });
      }
      // 后面的图片编码期间，前面的来源也可能变化。最后再核对整批，只向 ZIP 传编号和字节。
      const entries = ready.filter(({ item }) => selection.has(item) && readable(probe, item, true))
        .map(({ path, bytes }) => ({ path, bytes }));
      const skipped = selected.length - entries.length;
      const reports = [];
      if (entries.length && active()) {
        save(entries, single);
        reports.push(
          single
            ? message("pageImagesPickerPngRequested")
            : message("pageImagesSaved", { count: entries.length }),
        );
      }
      if (skipped) reports.push(message("pageImagesSkipped", { count: skipped }));
      if (active()) notice(reports.join(" "), !entries.length);
    }

    async function copyLinks(selected) {
      const links = selected.filter((item) => hasLink(item) && readable(probe, item, true))
        .map((item) => item.source);
      if (!active()) return;
      if (!links.length) return notice(message("pageImagesChanged"), true);
      await view.navigator.clipboard.writeText(links.join("\n"));
      if (active()) {
        notice(message("pageImagesCopyDone", {
          count: links.length,
          skipped: selected.length - links.length,
        }));
      }
    }

    async function run(event, action) {
      if (!event.isTrusted || event.defaultPrevented || busy || !active()) return;
      const button = event.currentTarget;
      if (button.disabled || !selection.size) return;
      const selected = matches.filter((item) => selection.has(item));
      // 锁定本次选择，保留触发按钮的焦点，让键盘仍能通过外壳退出。
      busy = true;
      button.setAttribute("aria-disabled", "true");
      const locked = panel.querySelectorAll("input:enabled,select:enabled,button:enabled");
      for (const el of locked) if (el !== button) el.disabled = true;
      try {
        await action(selected);
      } catch (_) {
        if (active()) {
          const failure = button === png ? message("pageImagesPickerPngFailed")
            : button === zip ? message("pageImagesZipFailed")
            : message("pageImagesCopyFailed");
          notice(failure, true);
        }
      } finally {
        if (!signal.aborted) {
          busy = false;
          button.removeAttribute("aria-disabled");
          for (const el of locked) el.disabled = false;
          toggle.disabled = toggle.hidden;
          reconcileSelection();
        }
      }
    }

    filters.addEventListener("input", filter, { signal });
    reset.addEventListener("click", () => {
      for (const input of [width, height, format, site]) input.value = "";
      filter();
    }, { signal });
    refresh.addEventListener("click", rescan, { signal });
    prev.addEventListener("click", () => showPage(page - 1, true), { signal });
    next.addEventListener("click", () => showPage(page + 1, true), { signal });
    all.addEventListener("change", () => {
      if (busy || !active()) return;
      notice();
      selection.clear();
      if (all.checked) {
        for (const item of matches) if (readable(probe, item)) selection.add(item);
      }
      reconcileSelection();
    }, { signal });
    grid.addEventListener("change", (event) => {
      const item = cards.get(event.target);
      if (busy || !item || !selectable(item) || !active()) return;
      notice();
      if (event.target.checked && readable(probe, item)) selection.add(item);
      else selection.delete(item);
      reconcileSelection();
    }, { signal });
    zip.addEventListener("click", (event) => run(event, download), { signal });
    png.addEventListener("click", (event) => run(event, (items) => download(items, true)), {
      signal,
    });
    copy.addEventListener("click", (event) => run(event, copyLinks), { signal });
    signal.addEventListener("abort", () => {
      releaseDownload();
      releaseGrid();
      selection.clear();
      items = matches = [];
      panel.remove();
      style.remove();
    }, { once: true });
    rescan();
  }

  globalThis.BrowserToolboxPageImages = Object.freeze({ open });
})();
