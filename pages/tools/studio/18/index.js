// SPDX-License-Identifier: GPL-3.0-or-later
import { createPageSource } from "../shared/page/page_source.js";
import {
  createMergedCache,
  decodeImage,
  decodeMerged,
  pixelBudget,
  renderImage,
  runImageTask,
} from "../shared/image/index.js";
import { button, node, segments } from "../shared/ui.js";
import { blank, change, checkPart, outputOptions, transition, visibleMasks } from "./editor.js";
import { selectionControls } from "./selection.js";

const targets = { ocr: "image.ocr", compress: "image.compress", color: "color.pick" };
const modes = ["crop", "arrow", "box", "text", "mask", "blur"];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const sizeLabel = ({ width, height }) => width + " × " + height + " px";

function previewFrame(canvas, state, actual = false) {
  const { width, height } = state.crop;
  const scale = actual
    ? 1
    : Math.min(1, 1600 / width, 3200 / height, Math.sqrt(2400000 / (width * height)));
  return renderImage(canvas, {
    ...outputOptions(state),
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  });
}
export function mount(ctx) {
  const t = (key, values) => ctx.t("studio18" + cap(key), values);
  const fmt = (n) => n.toLocaleString(document.documentElement.lang || undefined);
  const page = createPageSource({ toolId: "page.capture", signal: ctx.signal });
  const cache = createMergedCache();
  let source,
    sourceKind,
    history,
    preview,
    part,
    saved,
    version = 0,
    mode = "mask",
    busy = false,
    disposed = false,
    review,
    exclusive = false;
  let stopJob, returnToMenu = false;
  const locked = () => disposed || busy || exclusive || !!review;
  const crop = () => history?.present.crop;
  const dirty = () => !!selection?.pending || !!history && saved !== history.present;
  const btn = (id, run, options = {}, label = t(id)) => {
    const b = button(label, () => {
      try {
        Promise.resolve(run()).catch(report);
      } catch (error) {
        report(error);
      }
    }, options);
    b.dataset.s18 = id;
    return b;
  };
  const stage = node("div", "s18-stage"),
    notice = node("div", "s18-notice"),
    partial = node("section", "s18-partial");
  const picture = node("div", "s18-picture"),
    caption = node("div", "s18-caption"),
    fields = node("div", "s18-fields");
  const workspace = node("div", "s18-workspace"), empty = node("section", "s18-empty");
  const file = node("input");
  file.type = "file";
  file.hidden = true;
  file.accept = "image/png,image/jpeg,image/webp";
  file.dataset.s18 = "file";
  file.onchange = () => {
    const image = file.files[0];
    file.value = "";
    if (image) capture(null, image).catch(report);
  };
  const importBtn = btn("import", () => file.click());
  const ranges = segments(
    t("scope"),
    ["region", "visible", "full"].map((id) => [id, t(id)]),
    "region",
    () => ctx.changed("options"),
  );
  for (const [id, b] of ranges.buttons) b.dataset.s18 = id;
  const take = btn("capture", () => capture(ranges.value), { primary: true });
  const tools = modes.map((id) => {
    const b = btn(id, () => {
      if (!locked() && source) {
        mode = id;
        selection.reset();
        if (id === "text") fields.querySelector("input").focus();
      }
    });
    b.className = "chip";
    return b;
  });
  const undo = btn("undo", () => edit("undo"), { small: true }),
    redo = btn("redo", () => edit("redo"), { small: true });
  const copy = btn("copy", () => output("copy")), save = btn("save", () => output("save"));
  const menu = node("div", "s18-menu"), wrap = node("div", "s18-wrap");
  const more = btn("more", () => toggle(menu.hidden), { primary: true });
  menu.hidden = true;
  more.setAttribute("aria-expanded", "false");
  wrap.append(more, menu);
  const stop = btn("stop", cancelJob, { variant: "danger-outline" });
  function setActual(actual) {
    picture.classList.toggle("s18-actual", actual);
    zoom.setAttribute("aria-pressed", String(actual));
  }
  const zoom = btn("zoom", () => {
    const actual = !picture.classList.contains("s18-actual");
    return task(() => previewFrame(source.canvas, history.present, actual), (frame) => {
      replacePreview(frame);
      setActual(actual);
      return true;
    });
  }, { small: true, variant: "ghost" });
  const check = btn("review", () => output("review"), { small: true, variant: "ghost" });
  const keyboard = btn("select", () => {
    selection.begin();
    picture.focus();
  }, { small: true, variant: "ghost" });
  const extra = node("div", "s18-row s18-extra");
  extra.append(zoom, keyboard, check);
  ctx.localNote.hidden = true;
  ctx.actions.append(undo, redo, node("span", "v-div"), copy, save, wrap);
  ctx.toolbar.append(
    node("span", "ctrl-label", t("scope")),
    ranges.element,
    node("span", "v-div"),
    node("span", "ctrl-label", t("mark")),
    ...tools,
    extra,
    take,
    stop,
  );
  ctx.board.classList.add("s18-board");
  const live = node("progress", "s18-live");
  live.setAttribute("aria-label", t("full"));
  live.hidden = partial.hidden = true;
  stage.append(notice, live, partial, empty, fields, workspace, caption, file);
  workspace.append(picture);
  ctx.board.append(stage);
  empty.append(
    node("h2", "", t("start")),
    node("p", "", t("instructions")),
    btn("start", () => capture(ranges.value), { primary: true }),
    importBtn,
  );
  notice.setAttribute("role", "alert");
  notice.hidden = true;
  picture.tabIndex = 0;
  picture.setAttribute("role", "group");
  picture.setAttribute("aria-label", t("keyboard"));
  picture.title = t("keyboard");
  const selection = selectionControls({
    ctx,
    node,
    btn,
    t,
    picture,
    fields,
    size: crop,
    mode: () => mode,
    locked,
    refresh,
    apply: (...args) => edit("apply", args).catch(report),
  });
  function report(error) {
    if (disposed || !ctx.isCurrent()) return;
    const code = error?.name === "AbortError" ? "CANCELLED" : error?.code;
    const key = ({
      INVALID_INPUT: "invalid",
      UNSUPPORTED_TYPE: "unsupported",
      ANIMATED_IMAGE: "animated",
      IMAGE_LOCK_UNAVAILABLE: "lock",
      IMAGE_UNAVAILABLE: "image",
      ALPHA_REQUIRED: "alpha",
      STALE_RESULT: "stale",
      LIMIT_EXCEEDED: "limit",
      COPY_FAILED: "copyError",
      SAVE_FAILED: "saveError",
      CANCELLED: "cancelled",
    })[code];
    const restricted = ["RESTRICTED_PAGE", "PERMISSION_DENIED"].includes(code);
    if (code === "CANCELLED") {
      ctx.toast(t("cancelled"));
      return;
    }
    const message = restricted
      ? t("restricted")
      : key
      ? t(key)
      : code
      ? page.message(error)
      : t("failed");
    notice.hidden = false;
    const panel = node("div", "s18-error");
    notice.replaceChildren(panel);
    panel.append(node("p", "", message));
    const row = node("div", "s18-row");
    row.append(
      importBtn,
      btn(
        "back",
        () => {
          notice.hidden = true;
          notice.replaceChildren();
          refresh();
          take.focus();
        },
        {},
        t(source ? "back" : "return"),
      ),
    );
    panel.append(row);
    refresh();
    if (!locked()) importBtn.focus();
    if (restricted) notice.append(node("small", "", t("access")));
    ctx.board.scrollTop = 0;
  }
  function status() {
    if (!history) {
      ctx.status(t("instructions"));
      ctx.stats();
      return;
    }
    picture.style.setProperty("--s18-width", crop().width + "px");
    const size = sizeLabel(crop()), count = visibleMasks(history.present).length;
    Object.assign(stage.dataset, {
      version: String(version),
      masks: String(count),
      width: String(crop().width),
      height: String(crop().height),
    });
    caption.textContent = picture.classList.contains("s18-actual")
      ? "1:1 · " + size
      : t("preview", { size });
    ctx.status(t("result", { size, count: fmt(count) }), { ok: true });
    ctx.stats(t(mode === "blur" ? "blurHint" : "reminder"));
  }
  function refresh() {
    if (disposed) return;
    const block = locked(), pending = selection.pending;
    ctx.setDirty(dirty());
    take.textContent = t(source ? "recapture" : "capture");
    take.classList.toggle("btn-primary", !source);
    take.classList.toggle("btn-ghost", !!source);
    const host = notice.hidden ? (source ? extra : empty) : notice.querySelector(".s18-row");
    if (host && importBtn.parentNode !== host) host.append(importBtn);
    importBtn.classList.toggle("btn-primary", !notice.hidden);
    importBtn.classList.toggle("btn-ghost", !!source && notice.hidden);
    importBtn.disabled = block || pending;
    for (const b of [zoom, keyboard]) b.disabled = block || pending || !source;
    take.disabled = block || pending;
    stop.hidden = !stopJob;
    empty.hidden = !!source || !notice.hidden || !live.hidden;
    workspace.hidden = caption.hidden = extra.hidden = !source;
    for (const el of ranges.buttons.values()) el.disabled = block;
    for (const b of tools) {
      b.disabled = block || !source || pending;
      const selected = b.dataset.s18 === mode;
      b.classList.toggle("active", selected);
      b.setAttribute("aria-pressed", String(selected));
    }
    undo.disabled = block || pending || !history?.past.length;
    redo.disabled = block || pending || !history?.future.length;
    more.hidden = !Object.values(targets).some((id) => ctx.canHandoff(id));
    copy.disabled =
      save.disabled =
      more.disabled =
      check.disabled =
        block || pending || !source;
    for (const el of stage.querySelectorAll("button:not(.s18-fields button)")) {
      el.disabled = block || pending;
    }
    selection.sync();
    picture.tabIndex = source && !block ? 0 : -1;
    if (!busy) status();
  }
  function renderPart() {
    partial.replaceChildren();
    partial.hidden = !part || part.complete && part.startRow === 1;
    if (partial.hidden) return;
    const { startRow, endRow, totalRows, remaining, code, resumeId } = part;
    const summary = {
      start: fmt(startRow),
      end: fmt(endRow),
      total: fmt(totalRows),
      remaining: fmt(remaining),
      next: fmt(endRow + 1),
      percent: fmt(Math.round(endRow * 100 / totalRows)),
    };
    partial.dataset.state = part.complete ? "complete" : "partial";
    partial.dataset.reason = code || "";
    const box = node("div", "s18-summary");
    const row = node("div", "s18-row");
    row.append(
      btn("savePart", () => output("save"), { primary: true }, t("saveRows", exportRows())),
    );
    if (resumeId && remaining) row.append(btn("resume", () => capture("full", null, part)));
    if (!part.complete) row.append(btn("switch", () => capture("region")));
    const progress = node("progress");
    progress.max = totalRows;
    progress.value = endRow;
    progress.setAttribute("aria-label", t("full"));
    const range = node("div", "", t(remaining ? "range" : "last", summary));
    range.dataset.s18 = "range";
    const heading = part.complete ? t("finished", summary) : t("progress", summary);
    if (!part.complete) {
      const reason = {
        LIMIT_EXCEEDED: resumeId && saved !== history.present ? "partLimit" : "segmentLimit",
        RESTRICTED_PAGE: "limited",
        SOURCE_CHANGED: "changed",
        CANCELLED: "cancelled",
      }[code] || "interrupted";
      box.append(node("strong", "", "⚠ " + t(reason) + " "));
    }
    box.append(node("span", "", heading), row);
    partial.append(box, progress, range);
  }
  // 裁剪只改变本次下载的行号，不改变原页续截边界。
  function exportRows() {
    const start = part.startRow + crop().y;
    return { start: fmt(start), end: fmt(start + crop().height - 1) };
  }
  function toggle(open) {
    menu.hidden = !open;
    more.setAttribute("aria-expanded", String(open));
    if (!open) return;
    menu.replaceChildren(node("div", "s18-menu-label", t("merged", { size: sizeLabel(crop()) })));
    for (const [key, id] of Object.entries(targets)) {
      if (!ctx.canHandoff(id)) continue;
      const b = btn(key, () => output(key));
      b.append(node("small", "", t(key + "Hint", { count: visibleMasks(history.present).length })));
      menu.append(b);
    }
    menu.querySelector("button")?.focus();
  }
  function cancelJob() {
    stopJob?.cancel();
    page.cancel();
  }
  // 只在锁内计算，提交新画面或打开交接前先释放锁。过时的新资源由本任务销毁。
  async function task(work, commit, prepare) {
    if (locked() || !ctx.isCurrent()) return false;
    const trigger = menu.contains(document.activeElement) ? more : document.activeElement;
    toggle(false);
    notice.hidden = true;
    notice.replaceChildren();
    const job = stopJob = ctx.startJob();
    busy = true;
    refresh();
    ctx.status(t("working"));
    let result;
    try {
      // 选页与后台截图在编辑器锁外完成，取消和版本检查贯穿两个阶段。
      if (prepare) {
        await prepare(job);
        if (!job.current() || disposed) return false;
      }
      result = await runImageTask(work, { signal: job.signal });
      if (!job.current() || disposed) {
        result?.close?.();
        return false;
      }
      stopJob = null;
      stop.hidden = true;
      return await commit(result);
    } catch (error) {
      if (job.current() || !job.signal.aborted) report(error);
      return false;
    } finally {
      stopJob = null;
      busy = false;
      if (!live.hidden) {
        live.hidden = true;
        renderPart();
      }
      refresh();
      if (
        !disposed && ctx.isCurrent() && !review &&
        [document.body, trigger, stop].includes(document.activeElement)
      ) {
        const fallback = source ? picture : take;
        const available = ctx.root.contains(trigger) && !trigger.disabled &&
          !trigger.closest("[hidden]");
        const target = !notice.hidden ? importBtn : available ? trigger : fallback;
        target.focus({ preventScroll: true });
      }
    }
  }
  function replacePreview(frame) {
    preview?.close();
    preview = frame;
    picture.querySelector("canvas")?.remove();
    picture.prepend(frame.canvas);
  }
  function changed() {
    version++;
    cache.clear();
    ctx.changed();
    selection.reset();
    renderPart();
  }
  async function capture(scope, image, previous) {
    if (locked() || selection.pending) return;
    if (source) {
      const trigger = document.activeElement;
      exclusive = true;
      refresh();
      let allowed;
      try {
        allowed = await ctx.guard({
          title: t("replace"),
          message: t("protect"),
          confirm: t("replaceConfirm"),
          download,
        });
      } finally {
        exclusive = false;
        refresh();
      }
      if (ctx.isCurrent() && ctx.root.contains(trigger) && !trigger.disabled) {
        trigger.focus({ preventScroll: true });
      }
      if (!allowed || busy || !ctx.isCurrent()) return;
    }
    if (scope) ranges.set(scope);
    let next;
    const prepare = async ({ signal, current }) => {
      if (!image) {
        const request = {
          scope,
          signal,
          valid: current,
          onProgress: ({ endRow, totalRows }) => {
            if (!signal.aborted) {
              if (scope === "full" && totalRows > 0 && endRow > 0 && endRow <= totalRows) {
                partial.hidden = empty.hidden = true;
                live.hidden = false;
                live.max = totalRows;
                live.value = endRow;
              }
              ctx.status(t("working") + " " + fmt(endRow) + " / " + fmt(totalRows));
            }
          },
        };
        if (previous) {
          request.sourceId = previous.sourceId;
          request.resumeId = previous.resumeId;
          // P 的续截凭据只可领取一次，失败仍保留已得段。
          part = { ...part, resumeId: null };
          renderPart();
          refresh();
        }
        const result = await page.request(request);
        next = checkPart(result, previous);
        image = result.blob;
      }
    };
    return await task(async (signal) => {
      let decoded, frame;
      try {
        decoded = await decodeImage(image, { signal });
        if (next && (next.width !== decoded.width || next.height !== decoded.height)) {
          throw { code: "SOURCE_CHANGED" };
        }
        const present = blank(decoded);
        frame = previewFrame(decoded.canvas, present);
        return {
          decoded,
          frame,
          present,
          next,
          close() {
            decoded.close();
            frame.close();
          },
        };
      } catch (error) {
        decoded?.close();
        frame?.close();
        throw error;
      }
    }, ({ decoded, frame, present, next }) => {
      source?.close();
      source = decoded;
      sourceKind = scope || "local";
      part = next;
      history = { past: [], present, future: [] };
      saved = null;
      replacePreview(frame);
      setActual(false);
      changed();
      ctx.board.scrollTop = workspace.scrollTop = workspace.scrollLeft = 0;
      return true;
    }, prepare);
  }
  async function edit(action, args) {
    if (locked() || !source || action !== "apply" && selection.pending) return;
    if (action === "undo" && !history.past.length || action === "redo" && !history.future.length) {
      return;
    }
    await task(() => {
      const next = transition(history, action, args && change(history.present, mode, ...args));
      const frame = previewFrame(
        source.canvas,
        next.present,
        picture.classList.contains("s18-actual"),
      );
      return { next, frame, close: frame.close };
    }, ({ next, frame }) => {
      history = next;
      replacePreview(frame);
      changed();
      return true;
    });
    if (ctx.isCurrent() && !disposed) picture.focus({ preventScroll: true });
  }
  async function merged(signal) {
    const { width, height } = crop();
    const bytes = width * height * 4;
    // 极限尺寸下先归还预览额度，保留只读源图。编码失败也要恢复可编辑画面。
    const drop = preview && pixelBudget.available < 2 * bytes;
    if (drop) {
      preview.close();
      preview = null;
    }
    try {
      return await cache.get(version, source.canvas, { ...outputOptions(history.present), signal });
    } finally {
      if (drop && !disposed) {
        setActual(false);
        replacePreview(previewFrame(source.canvas, history.present));
      }
    }
  }
  function saveBlob(slice) {
    const segmented = part && (part.startRow > 1 || !part.complete);
    const start = segmented ? part.startRow + crop().y : 0;
    const suffix = segmented ? "-" + start + "-" + (start + crop().height - 1) : "";
    if (!ctx.download(slice.data, "screenshot" + suffix + ".png", "image/png")) {
      throw { code: "SAVE_FAILED" };
    }
    if (segmented && ctx.isCurrent()) {
      ctx.toast(t("savedRows", exportRows()));
      if (part.code === "LIMIT_EXCEEDED" && !partial.hidden) {
        partial.querySelector("strong").textContent = "⚠ " + t("segmentLimit") + " ";
      }
    }
    saved = history.present;
    ctx.setDirty(dirty());
    return true;
  }
  // W 关闭保留实例时也能下载，不能借用另一个活动实例的任务。
  async function download() {
    if (!source || busy || selection.pending || disposed) return false;
    const expected = version;
    busy = true;
    refresh();
    try {
      const slice = await runImageTask(merged, { signal: ctx.signal });
      return expected === version && !disposed && saveBlob(slice);
    } catch (error) {
      report(error);
      return false;
    } finally {
      busy = false;
      refresh();
    }
  }
  async function output(action) {
    if (!source || selection.pending) return false;
    return await task(async (signal) => {
      const slice = await merged(signal);
      if (action === "save" || action === "copy") return { slice };
      let frame;
      try {
        const drop = preview && pixelBudget.available < slice.width * slice.height * 8;
        if (drop) {
          preview.close();
          preview = null;
        }
        try {
          frame = await decodeMerged(slice, { signal });
        } finally {
          if (drop && !disposed) {
            setActual(false);
            replacePreview(
              frame
                ? previewFrame(frame.canvas, blank(frame.canvas))
                : previewFrame(source.canvas, history.present),
            );
          }
        }
        return { slice, frame, close: frame.close };
      } catch (error) {
        frame?.close();
        throw error;
      }
    }, async ({ slice, frame }) => {
      if (action === "save") return saveBlob(slice);
      if (action === "copy") {
        const release = pixelBudget.reserve(slice.width, slice.height);
        try {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": slice.data })]);
        } catch {
          throw { code: "COPY_FAILED" };
        } finally {
          release();
        }
        if (ctx.isCurrent()) ctx.toast(t("copied"));
        return true;
      }
      showReview(action, slice, frame);
      return true;
    });
  }
  function showReview(action, slice, frame) {
    const dialog = node("dialog", "s18-review"),
      row = node("div", "s18-row"),
      body = node("div", "s18-comparison"),
      info = node("div");
    const snapshot = ctx.revision(), count = visibleMasks(history.present).length;
    dialog.setAttribute("aria-label", t("review"));
    const heading = node("div", "s18-heading");
    heading.append(
      node(
        "h2",
        "",
        (part && (!part.complete || part.startRow > 1)
          ? t("segment", exportRows())
          : t(sourceKind)) + " · " + sizeLabel(slice),
      ),
      node("strong", "s18-badge", t("count", { count: fmt(count) })),
    );
    dialog.append(heading, body, row);
    info.append(
      node("strong", "", t("reviewCopy")),
      node("p", "", t("safety")),
      node("p", "s18-tip", t("history")),
    );
    body.append(frame.canvas, info);
    frame.canvas.setAttribute("aria-label", t("review"));
    const back = btn("back", () => close());
    back.autofocus = true;
    row.append(back);
    function close() {
      if (review?.dialog !== dialog) return;
      review = null;
      dialog.close();
      dialog.remove();
      frame.close();
      refresh();
      if (ctx.isCurrent()) (action === "review" || more.hidden ? check : more).focus();
    }
    for (const key of ["color", "compress", "ocr"]) {
      const id = targets[key];
      if (!ctx.canHandoff(id)) continue;
      row.append(btn(
        "send-" + key,
        async () => {
          if (
            review?.dialog !== dialog || !ctx.current(snapshot) || slice.version !== version ||
            !ctx.canHandoff(id)
          ) return;
          close();
          exclusive = true;
          refresh();
          try {
            returnToMenu = true;
            const result = await ctx.handoff(id, {
              ...slice,
              originLabel: t("count", { count: fmt(count) }),
            });
            if (!result.ok && result.code !== "CANCELLED" && ctx.isCurrent()) {
              const message = ctx.footer.querySelector("#tool-status")?.textContent;
              ctx.toast(message || t("failed"), true);
            }
          } finally {
            exclusive = false;
            refresh();
            if (ctx.isCurrent()) returnToMenu = false;
            if (!disposed && ctx.isCurrent() && document.activeElement === document.body) {
              (more.hidden ? check : more).focus();
            }
          }
        },
        { primary: key === action },
        t(key === "color" ? key : "send" + cap(key)),
      ));
    }
    dialog.onkeydown = (e) => {
      if (e.key !== "Tab") return;
      const last = row.lastElementChild;
      if (e.shiftKey && document.activeElement === back) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        back.focus();
      }
    };
    dialog.oncancel = (e) => {
      e.preventDefault();
      close();
    };
    review = { dialog, close };
    ctx.root.append(dialog);
    try {
      dialog.showModal();
      back.focus();
    } catch (error) {
      close();
      throw error;
    }
  }
  const listeners = new AbortController();
  document.addEventListener("pointerdown", (e) => {
    if (!wrap.contains(e.target)) toggle(false);
  }, { signal: listeners.signal });
  wrap.onfocusout = (e) => {
    if (!wrap.contains(e.relatedTarget)) toggle(false);
  };
  ctx.root.addEventListener("keydown", (e) => {
    if (!ctx.isCurrent() || e.isComposing || e.defaultPrevented || e.target.closest("dialog")) {
      return;
    }
    if (!menu.hidden && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      const buttons = [...menu.querySelectorAll("button")];
      if (!buttons.length) return;
      e.preventDefault();
      const i = buttons.indexOf(document.activeElement);
      const next = e.key === "Home"
        ? 0
        : e.key === "End"
        ? buttons.length - 1
        : (i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
      return;
    }
    if (e.key === "Escape") {
      if (!menu.hidden) {
        toggle(false);
        more.focus();
      } else if (stopJob) cancelJob();
      else if (selection.pending && !locked()) {
        selection.reset();
        picture.focus();
      } else if (!notice.hidden && !locked()) {
        notice.querySelector('[data-s18="back"]').click();
      } else return;
      e.preventDefault();
      return;
    }
    if (e.target.tagName === "INPUT" || locked()) return;
    if ((e.ctrlKey || e.metaKey) && ["z", "y"].includes(e.key.toLowerCase())) {
      e.preventDefault();
      edit(e.shiftKey || e.key.toLowerCase() === "y" ? "redo" : "undo").catch(report);
    }
  }, { signal: listeners.signal });
  function suspend() {
    cancelJob();
    toggle(false);
    review?.close();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    suspend();
    listeners.abort();
    page.dispose();
    cache.clear();
    source?.close();
    preview?.close();
    history =
      source =
      preview =
      part =
      saved =
        null;
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  refresh();
  return {
    get dirty() {
      return dirty();
    },
    get revision() {
      return version;
    },
    get selectionRevision() {
      return ctx.revision().selection;
    },
    inspectInput() {
      return {
        occupied: !!source,
        dirty: dirty(),
        revision: version,
        selectionRevision: ctx.revision().selection,
      };
    },
    download,
    suspend,
    resume() {
      refresh();
      // 交接期间按钮被禁用，宿主可能没有记录到原焦点。只在返回截图页时补回。
      if (returnToMenu && !exclusive && !disposed && ctx.isCurrent()) {
        returnToMenu = false;
        (more.hidden ? check : more).focus({ preventScroll: true });
      }
    },
    dispose,
  };
}
