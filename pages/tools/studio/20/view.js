// SPDX-License-Identifier: GPL-3.0-or-later
import { bytes, delta, files, formats, ready } from "./model.js";
import { LIMITS } from "../shared/limits.js";

export function createView(ctx, t, api) {
  const { node: n, button, board } = ctx;
  const box = (cls, ...children) => {
    const el = n("div", "s20-" + cls);
    el.append(...children);
    return el;
  };
  function mark(el, id) {
    el.dataset.s20 = id;
    return el;
  }
  function btn(id, text, run, disabled = false, primary = false) {
    return mark(button(text, run, { disabled, primary }), id);
  }
  function field(id, type, label, value, change) {
    const input = mark(n("input"), id);
    input.type = type;
    input.setAttribute("aria-label", label);
    input.value = value;
    input.onchange = () => change(input.value);
    return input;
  }
  const picker = mark(n("input"), "files");
  picker.type = "file";
  picker.accept = "image/png,image/webp,image/jpeg";
  picker.multiple = true;
  picker.hidden = true;
  picker.onchange = () => {
    api.add([...picker.files]);
    picker.value = "";
  };
  const open = btn("import", t("Import"), () => picker.click());
  const zip = btn("zip", "", api.zip, true, true);
  ctx.actions.append(picker, open, zip);
  ctx.localNote.textContent = t("Privacy");
  const side = n("aside", "s20-queue"),
    stage = box("stage"),
    panel = n("section", "s20-options"),
    bar = box("bar");
  const notice = box("notice");
  notice.setAttribute("aria-live", "polite");
  board.classList.add("s20-board");
  board.append(bar, notice, side, stage, panel);
  let observer, rendered, painted, viewId, split = 50, zoom = 1, x = 0, y = 0, expanded = false;
  const colorName = (color) =>
    color === "#ffffff" ? t("white") : color === "#000000" ? t("black") : color;
  function compare(r, p) {
    if (viewId !== r.id) {
      viewId = r.id;
      split = 50;
      zoom = 1;
      x = y = 0;
      expanded = false;
    }
    const alpha = r.state === "Alpha";
    for (const c of [p.before.canvas, p.after.canvas]) c.style.transform = "";
    const left = box("before", p.before.canvas), right = box("after", p.after.canvas);
    const original = t("Original") + " " + formats[r.type.split("/")[1]] + " · " +
      bytes(r.blob.size);
    const target = (r.keep ? t("Original") : formats[r.options.format]) + " · " +
      bytes(r.result.size) + " " + delta(r.blob.size, r.result.size);
    const labels = box(
      "line",
      n(
        "span",
        "s20-tag",
        alpha ? t("AlphaSource", { format: formats[r.type.split("/")[1]] }) : original,
      ),
      n(
        "span",
        "s20-tag",
        alpha ? t("AlphaPreview", { color: colorName(r.options.color) }) : target,
      ),
    );
    const area = box(alpha ? "pair" : "canvas", left, right);
    const size = r.width + " × " + r.height;
    const out = p.after.canvas;
    const caption = box(
      "caption",
      size +
        (r.width !== out.width || r.height !== out.height
          ? " → " + out.width + " × " + out.height
          : "") +
        " px",
      r.label ? " · " + r.label : "",
    );
    stage.append(labels, area, caption);
    if (alpha) {
      right.style.background = r.options.color;
      return;
    }
    area.style.aspectRatio = r.width + " / " + r.height;
    area.style.setProperty("--ratio", String(r.width / r.height));
    const slider = field("compare", "range", t("Compare"), split, () => {});
    slider.min = 0;
    slider.max = 100;
    const line = box("divider", n("span", "", "↔"));
    const scale = n("span");
    function sync() {
      area.style.setProperty("--split", split + "%");
      for (const c of [p.before.canvas, p.after.canvas]) {
        c.style.transform = "translate(" + x + "px," + y + "px) scale(" + zoom + ")";
      }
      scale.textContent = Math.round(zoom * 100) + "%";
    }
    function pan(dx, dy) {
      const mx = (zoom - 1) * area.clientWidth / 2, my = (zoom - 1) * area.clientHeight / 2;
      x = Math.min(mx, Math.max(-mx, x + dx));
      y = Math.min(my, Math.max(-my, y + dy));
      sync();
    }
    slider.oninput = () => {
      split = slider.valueAsNumber;
      sync();
    };
    slider.onkeydown = (e) => {
      if (!e.shiftKey || !e.key.startsWith("Arrow")) return;
      e.preventDefault();
      pan(
        ({ ArrowLeft: -16, ArrowRight: 16 })[e.key] || 0,
        ({ ArrowUp: -16, ArrowDown: 16 })[e.key] || 0,
      );
    };
    area.onpointerdown = (e) => {
      if (e.target === slider) return;
      const rect = area.getBoundingClientRect();
      if (Math.abs(e.clientX - rect.left - rect.width * split / 100) < 12) {
        slider.focus({ preventScroll: true });
        area.setPointerCapture(e.pointerId);
        area.onpointermove = (m) => {
          split = Math.min(
            100,
            Math.max(0, Math.round((m.clientX - rect.left) * 100 / rect.width)),
          );
          slider.value = String(split);
          sync();
        };
        return;
      }
      if (zoom === 1) return;
      area.setPointerCapture(e.pointerId);
      area.onpointermove = (m) => pan(m.movementX, m.movementY);
    };
    area.onlostpointercapture = () => area.onpointermove = null;
    function adjust(v) {
      zoom = Math.min(8, Math.max(1, v));
      pan(0, 0);
    }
    area.append(line, slider);
    stage.append(
      box(
        "tools",
        n("span", "", t("Compare")),
        btn("less", "−", () => adjust(zoom / 1.25)),
        scale,
        btn("more", "+", () => adjust(zoom * 1.25)),
        btn("reset", t("Reset"), () => adjust(1)),
      ),
    );
    sync();
  }
  // 预览解码可以在按下和抬起之间结束。工具条常驻，队列按图片对象复用，
  // 撤销恢复的是新快照，禁止旧条目的事件闭包继续操作旧对象。
  const title = n("b"), list = box("list"), select = mark(n("select"), "switch");
  const controls = box("tools"), menu = n("details", "s20-menu");
  const summary = n("summary", "btn", t("QueueActions"));
  menu.append(summary);
  const clear = btn("clear", t("Clear"), () => api.remove(true));
  const page = btn("page", t("Page"), api.page);
  const undoButton = btn("undo", t("Undo"), api.undo);
  const redoButton = btn("redo", t("Redo"), api.forward);
  controls.append(page, undoButton, redoButton);
  side.append(box("line", title, clear), list, controls);
  const narrowPage = btn("narrowPage", t("Page"), api.page);
  const narrowUndo = btn("narrowUndo", t("Undo"), api.undo);
  const narrowRedo = btn("narrowRedo", t("Redo"), api.forward);
  const narrowBatch = btn("narrowBatch", t("Batch"), api.batch);
  const narrowClear = btn("narrowClear", t("Clear"), () => api.remove(true));
  menu.append(
    box(
      "tools",
      btn("narrowImport", t("Import"), () => picker.click()),
      narrowPage,
      narrowUndo,
      narrowRedo,
      narrowClear,
      narrowBatch,
    ),
  );
  const badge = n("span", "s20-badge");
  bar.append(select, menu, badge);
  select.setAttribute("aria-label", t("Queue"));
  let currentRows = [], currentActive;
  select.onchange = () => api.select(currentRows[select.selectedIndex]);
  const entries = new Map();
  function write(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }
  function entry(r) {
    const row = box("row"), opt = n("option");
    const pick = btn("item" + r.id, "", () => api.select(r));
    const amount = n("span"), change = n("strong"), tag = n("span", "s20-tag");
    const note = t(
      r.from === "page.capture" ? "Capture" : r.from === "page.images" ? "Page" : "Local",
    );
    pick.append(
      n("b", "s20-name", r.name),
      box("line", amount, change),
      box("tags", tag, n("span", "s20-source", note)),
    );
    const check = field(
      "include" + r.id,
      "checkbox",
      t("Include") + " " + r.name,
      "",
      () => api.toggle(r, check.checked),
    );
    row.append(pick, check);
    Object.assign(row.dataset, { source: r.from, id: r.id });
    return { row, opt, pick, amount, change, tag, check };
  }
  function queue(rows, active, fetching, undo, redo) {
    write(title, t("Queue") + " (" + rows.length + ")");
    clear.disabled = narrowClear.disabled = !rows.length;
    page.disabled = narrowPage.disabled = fetching;
    undoButton.disabled = narrowUndo.disabled = !undo;
    redoButton.disabled = narrowRedo.disabled = !redo;
    currentRows = rows;
    for (const [r, { row, opt }] of entries) {
      if (rows.includes(r)) continue;
      row.remove();
      opt.remove();
      entries.delete(r);
    }
    for (const [i, r] of rows.entries()) {
      if (!entries.has(r)) entries.set(r, entry(r));
      const { row, opt, pick, amount, change, tag, check } = entries.get(r);
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
      if (select.children[i] !== opt) select.insertBefore(opt, select.children[i] ?? null);
      if (opt.value !== String(i)) opt.value = String(i);
      write(
        opt,
        t("Queue") + " " + (i + 1) + " / " + rows.length + "　" + r.name +
          (r.state === "Alpha" ? "" : " · " + t(r.state)),
      );
      Object.assign(row.dataset, {
        state: r.state,
        width: r.width || "",
        height: r.height || "",
        active: r === active,
      });
      pick.setAttribute("aria-pressed", String(r === active));
      const format = r.keep ? t("Original") : formats[r.options.format];
      write(amount, bytes(r.blob.size) + " → " + (ready(r) ? bytes(r.result.size) : format));
      write(change, ready(r) ? delta(r.blob.size, r.result.size) : t(r.state));
      write(tag, r.state === "Alpha" ? t("FillAction") : format + " · " + t(r.state));
      if (check.checked !== r.checked) check.checked = r.checked;
      check.disabled = !ready(r);
    }
    if (currentActive !== active || select.selectedIndex !== rows.indexOf(active)) {
      select.selectedIndex = rows.indexOf(active);
      currentActive = active;
    }
    select.disabled = !active;
    const target = active?.state === "Alpha" ? active : rows.find((x) => x.state === "Alpha");
    write(badge, target ? t("Pending", { n: rows.indexOf(target) + 1 }) : "");
  }
  function settings(r, rows) {
    const o = r.options,
      alpha = r.state === "Alpha",
      busy = ["Waiting", "Decoding", "Encoding"].includes(r.state);
    const number = rows.indexOf(r) + 1;
    const title = t("Params", { n: number });
    const apply = btn(
      "batch",
      t("Batch"),
      api.batch,
      busy || !r.width || rows.length < 2 ||
        rows.some((x) => ["Waiting", "Decoding", "Encoding"].includes(x.state)),
    );
    const scope = box("scope", n("small", "", t("Only")), apply);
    panel.append(box("line", n("strong", "", alpha ? t("Fill") : title), scope));
    const group = box("formats");
    for (const [key, text] of Object.entries(formats)) {
      const b = btn(key, text, () => api.edit({ format: key }), busy || !r.width);
      b.setAttribute("aria-pressed", String(!r.keep && key === o.format));
      group.append(b);
    }
    panel.append(box("format", n("strong", "", t("Format")), group));
    const extra = box("extra");
    if (o.format !== "png") {
      const pct = n("b", "", (r.draft?.quality ?? o.quality) + "%");
      const q = field(
        "quality",
        "range",
        t("Quality"),
        r.draft?.quality ?? o.quality,
        (v) => api.edit({ quality: +v }),
      );
      q.min = 1;
      q.max = 100;
      q.disabled = busy || !r.width;
      q.oninput = () => {
        pct.textContent = q.value + "%";
        api.draft("quality", q.value);
      };
      extra.append(box("line", n("strong", "", t("Quality")), pct), q);
    }
    const lock = btn(
      "lock",
      t(o.lock ? "Locked" : "Unlocked"),
      () => api.edit({ lock: !o.lock }),
      busy || !r.width,
    );
    lock.setAttribute("aria-pressed", String(o.lock));
    const sizes = box("sizes");
    for (const key of ["width", "height"]) {
      const input = field(
        key,
        "number",
        t(key),
        r.draft?.[key] ?? o[key] ?? "",
        (v) => api.edit({ [key]: +v }),
      );
      input.oninput = () => api.draft(key, input.value);
      input.min = 1;
      input.max = LIMITS.imageSide;
      input.disabled = busy || !r.width;
      const label = n("label", "", key === "width" ? "W" : "H");
      label.append(input);
      sizes.append(label);
    }
    extra.append(box("line", n("strong", "", t("Size")), lock), sizes);
    if (!alpha) {
      const toggle = btn("expand", t(expanded ? "Collapse" : "Expand"), () => {
        expanded = !expanded;
        extra.classList.toggle("s20-open", expanded);
        toggle.textContent = t(expanded ? "Collapse" : "Expand");
        toggle.setAttribute("aria-expanded", String(expanded));
      });
      toggle.setAttribute("aria-expanded", String(expanded));
      if (expanded) extra.classList.add("s20-open");
      panel.append(toggle, extra);
    }
    if (alpha) {
      const colors = box("tools", n("strong", "", t("ChooseFill")));
      for (const [id, color] of [["white", "#ffffff"], ["black", "#000000"]]) {
        const b = btn(id, (o.color === color ? "✓ " : "") + t(id), () => api.edit({ color }));
        b.setAttribute("aria-pressed", String(o.color === color));
        colors.append(b);
      }
      const label = n("label", "s20-color", t("Custom"));
      const color = field(
        "color",
        "color",
        t("Custom"),
        r.draft?.color ?? o.color,
        (color) => api.edit({ color }),
      );
      color.oninput = () => api.draft("color", color.value);
      label.append(color);
      colors.append(label);
      panel.append(
        colors,
        box("warn", n("span", "", t("AlphaNote", { color: colorName(o.color) }))),
        box(
          "alphaFoot",
          n(
            "span",
            "",
            (r.width === o.width && r.height === o.height
              ? o.width + " × " + o.height + " px · " + t("OriginalSize")
              : r.width + " × " + r.height + " → " + o.width + " × " + o.height + " px") +
              (r.label ? " · " + r.label : ""),
          ),
          btn("transparent", t("Transparent"), () => api.edit({ format: "webp" })),
        ),
        box(
          "bottom",
          n("span", "", rows.length > 1 ? t("Unchanged", { n: rows.length - 1 }) : t("Only")),
          btn("cancel", t("Cancel"), () => api.action("cancel")),
          btn(
            "confirm",
            t("Confirm", { color: colorName(o.color) }),
            () => api.action("confirm"),
            true,
            true,
          ),
        ),
      );
      return;
    }
    if (r.state === "larger") {
      panel.append(
        box(
          "warn",
          bytes(r.blob.size) + " → " + bytes(r.result.size) + " · " + t("Increase") + " " +
            bytes(r.result.size - r.blob.size) + " (" +
            delta(r.blob.size, r.result.size).replace(/^−/, "") + ")",
        ),
        n("span", "s20-skip", t("LargerSkip")),
        btn("keep", t("Keep") + " · " + bytes(r.blob.size), () => api.action("keep")),
      );
    }
    if (r.failure) panel.append(box("error", t(r.failure)));
    if (busy) panel.append(btn("stop", t("Stop"), () => api.action("stop")));
    if (["Failed", "Stopped"].includes(r.state)) {
      panel.append(btn("retry", t("Retry"), () => api.action("retry")));
    }
    if (r.failure) panel.append(box("remaining"));
    panel.append(
      btn("pending", "", () => api.select(currentRows.find((x) => x.state === "Alpha"))),
    );
    const include = field(
      "include",
      "checkbox",
      t("Include"),
      "",
      () => api.toggle(r, include.checked),
    );
    include.checked = r.checked;
    include.disabled = !ready(r);
    const label = n("label", "s20-check");
    label.append(include, t("Include"));
    panel.append(
      box("bottom", label, btn("remove", t("Remove"), () => api.remove(false))),
      btn(
        "download",
        t("Download") +
          (ready(r)
            ? " " + (r.keep ? t("Original") : formats[o.format]) + " (" + bytes(r.result.size) + ")"
            : ""),
        api.save,
        !ready(r),
        true,
      ),
    );
  }
  function visible(p) {
    return painted === p &&
      [p.before.canvas, p.after.canvas].every((c) =>
        c.isConnected && c.width > 0 && c.height > 0 && c.getClientRects().length > 0
      );
  }
  const problem = box("error"),
    progress = box("tools", t("Receiving"), btn("stopPage", t("Cancel"), api.cancelPage));
  let card, pageOrigin;
  function dropCard() {
    card?.replaceChildren();
    card?.remove();
    card = null;
    incoming = null;
  }
  function release(dispose) {
    dropCard();
    progress.remove();
    pageOrigin = null;
    receiving = false;
    board.dataset.incoming = "false";
    notice.classList.toggle("s20-active", !!problem.parentNode);
    observer?.disconnect();
    displayed = painted = null;
    if (dispose) {
      entries.clear();
      currentRows = [];
      currentActive = rendered = null;
      panel.replaceChildren();
      stage.replaceChildren();
      list.replaceChildren();
      select.replaceChildren();
    }
  }
  let resumeFocus, incoming, receiving, lastError, displayed, lastPhase = null, version, drafting;
  const totals = n("span", "s20-totals");
  ctx.footer.querySelector(".status-group").after(totals);
  function render({ rows, active: r, preview, pending, fetching, error, undo, redo }) {
    const focus = board.contains(document.activeElement)
      ? document.activeElement.dataset.s20
      : null;
    const started = fetching && !receiving;
    const stopped = receiving && !fetching && !pending;
    if (started) pageOrigin = focus === "narrowPage" ? narrowPage : page;
    const count = files(rows).length;
    zip.disabled = !count;
    zip.hidden = !rows.length;
    write(zip, t(count && count === rows.length ? "All" : "ReadyCount", { n: count }));
    queue(rows, r, fetching, undo, redo);
    board.dataset.empty = String(!r);
    board.dataset.incoming = String(!!pending);
    narrowBatch.hidden = r?.state !== "Alpha";
    board.dataset.alpha = String(r?.state === "Alpha");
    const received = pending && pending !== incoming;
    const decided = incoming && !pending;
    if (pending !== incoming || fetching !== receiving || error !== lastError) {
      if (error) {
        write(problem, error);
        if (!problem.parentNode) notice.prepend(problem);
      } else problem.remove();
      if (fetching) {
        if (!progress.parentNode) notice.append(progress);
      } else progress.remove();
      notice.classList.toggle("s20-active", !!(error || fetching || pending));
      if (pending !== incoming) {
        dropCard();
        if (pending) {
          incoming = pending;
          card = box("incoming");
          notice.append(card);
          const { image } = pending;
          const prompt = n("strong", "", t("PendingPage"));
          card.append(
            image.canvas,
            box(
              "description",
              prompt,
              n("span", "", t("Page") + " · " + image.width + " × " + image.height + " px"),
              n("span", "", t("Privacy")),
            ),
            box(
              "tools",
              btn("reject", t("Cancel"), () => api.decide(false)),
              btn(
                "accept",
                t("Append"),
                () => api.decide(true),
                false,
                true,
              ),
            ),
          );
        }
      }
      receiving = fetching;
      lastError = error;
    }

    // 只有所选图片或它自己的处理阶段发生变化时才重建参数。其他图片完成、
    // 预览到达及下载勾选都不得中断正在进行的输入、选择和指针操作。
    const phase = r && ["Waiting", "Encoding", "Decoding"].includes(r.state) ? "busy" : r?.state;
    const refresh = rendered !== r || phase !== lastPhase || r?.version !== version ||
      (drafting && !r?.draft);
    const redraw = refresh || preview !== displayed;
    if (rendered !== r) {
      expanded = false;
      resumeFocus = null;
    } else if (refresh && phase === "busy" && panel.contains(document.activeElement)) {
      resumeFocus = focus;
    }
    if (redraw) {
      observer?.disconnect();
      painted = null;
      displayed = preview;
      stage.replaceChildren();
      if (!r) {
        stage.append(btn("choose", t("Import"), () => picker.click()), n("span", "", t("Drop")));
      } else if (preview) compare(r, preview);
      else stage.append(n("strong", "", r.name), n("span", "", t(r.failure || r.state)));
    } else if (r && !preview) write(stage.lastChild, t(r.failure || r.state));
    if (refresh) {
      panel.replaceChildren();
      if (r) settings(r, rows);
    }
    rendered = r;
    lastPhase = phase;
    version = r?.version;
    drafting = !!r?.draft;
    const find = (id) => panel.querySelector('[data-s20="' + id + '"]');
    const apply = find("batch");
    if (apply) {
      narrowBatch.disabled = apply.disabled = !r.width || rows.length < 2 ||
        rows.some((x) => x.draft || ["Waiting", "Decoding", "Encoding"].includes(x.state));
    }
    const waiting = rows.filter((x) => x.state === "Alpha");
    const hint = find("pending");
    if (hint) {
      hint.hidden = !waiting.length;
      if (waiting.length) {
        write(hint, t("AlphaHint", { n: rows.indexOf(waiting[0]) + 1, name: waiting[0].name }));
      }
    }
    const remaining = panel.querySelector(".s20-remaining");
    if (remaining) write(remaining, count ? t("StillReady", { n: count }) : "");
    const include = find("include");
    if (include && include.checked !== r.checked) include.checked = r.checked;
    if (r?.draft) {
      for (const el of panel.querySelectorAll("button,input")) {
        if (
          !Object.hasOwn(r.draft, el.dataset.s20) &&
          !["resetDraft", "expand"].includes(el.dataset.s20)
        ) el.disabled = true;
      }
      if (!panel.querySelector('[data-s20="resetDraft"]')) {
        panel.append(btn("resetDraft", t("Cancel"), () => api.action("resetDraft")));
      }
    }
    if (r?.state === "Alpha" && !r.draft) {
      const confirm = find("confirm");
      if (preview || !error) find("preview")?.remove();
      if (redraw && preview && preview.version === r.version && preview.result === r.result) {
        // 两帧后复核本次渲染节点，异步解码失败或过期画布始终不能确认。
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (
              !confirm.isConnected || r.draft || displayed !== preview || ctx.signal.aborted
            ) return;
            const enable = () => {
              if (
                !confirm.isConnected || r.draft || displayed !== preview || ctx.signal.aborted
              ) return;
              painted = preview;
              confirm.disabled = !visible(preview);
              if (!confirm.disabled) observer?.disconnect();
            };
            if (typeof IntersectionObserver === "undefined") enable();
            else {
              observer = new IntersectionObserver((entries) => {
                if (entries.some((e) => e.isIntersecting && e.intersectionRatio > 0)) enable();
              });
              observer.observe(stage.querySelector(".s20-pair"));
            }
          })
        );
      } else if (!preview && error && !find("preview")) {
        panel.append(btn("preview", t("Retry"), () => api.action("preview")));
      }
    }

    const diff = ready(r) ? r.blob.size - r.result.size : 0;
    ctx.status(
      error ||
        (diff
          ? (diff > 0 ? t("Saved") : t("Increase")) + " " + bytes(Math.abs(diff)) + " (" +
            delta(r.blob.size, r.result.size).replace(/^−/, "") + ")"
          : r
          ? t(r.state)
          : pending
          ? t("PendingPage")
          : t("Drop")),
      { error: !!error || !!r?.failure, warning: diff < 0 || r?.state === "Alpha", ok: diff > 0 },
    );
    write(totals, waiting.length ? t("PendingTotal", { n: waiting.length, count }) : "");
    ctx.stats(r ? t("Check") : t("Privacy"));
    if (
      started &&
      (["page", "narrowPage"].includes(focus) || document.activeElement === document.body)
    ) {
      progress.querySelector("button").focus({ preventScroll: true });
    }
    if (stopped && document.activeElement === document.body) {
      pageOrigin?.focus({ preventScroll: true });
    }
    if (received && (!r || !focus || ["page", "narrowPage", "stopPage"].includes(focus))) {
      card.querySelector("button").focus();
    }
    if (decided && document.activeElement === document.body) {
      const target = !r
        ? stage.querySelector("button")
        : select.getClientRects().length
        ? select
        : entries.get(r).pick;
      target.focus();
    }
    if (phase !== "busy" && resumeFocus) {
      if (document.activeElement === document.body) {
        (find(resumeFocus) ?? find("retry") ?? find(r.options.format))?.focus({
          preventScroll: true,
        });
      }
      resumeFocus = null;
    }
    if (focus && document.activeElement === document.body) {
      const next = board.querySelector('[data-s20="' + focus + '"]');
      if (next && !next.disabled) next.focus({ preventScroll: true });
      else if (
        r && ["confirm", "cancel", "transparent", "resetDraft", "stop", "keep"].includes(focus)
      ) {
        (find("retry") ?? find(r.options.format))?.focus({ preventScroll: true });
      }
    }
  }
  ctx.signal.addEventListener("abort", () => observer?.disconnect(), { once: true });
  return { render, visible, release };
}
