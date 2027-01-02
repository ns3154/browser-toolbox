// SPDX-License-Identifier: GPL-3.0-or-later
import {
  checkBatch,
  decodeImage,
  encodeImage,
  hasAlpha,
  renderImage,
  runImageTask,
} from "../shared/image/index.js";
import { diagnostic, LIMITS } from "../shared/limits.js";
import { createPageSource } from "../shared/page/page_source.js";
import { archive, batchOptions, defaults, filename, files, ready, resize } from "./model.js";
import { receiver } from "./receive.js";
import { createView } from "./view.js";

export function mount(ctx) {
  const t = (key, args) => ctx.t("studio20" + key, args);
  const source = createPageSource({ toolId: ctx.descriptor.id, signal: ctx.signal });
  const history = [], redo = [], jobs = new Map();
  let rows = [],
    active,
    serial = 0,
    paused = false,
    disposed = false,
    pending,
    fetching = false,
    error = "";
  let preview, previewTask;
  const live = () => !disposed && !paused && ctx.isCurrent();
  const snapshot = () => ({ rows: rows.map((r) => ({ ...r })), id: active?.id });
  function inspectInput() {
    const v = ctx.revision();
    return {
      dirty: !!rows.length,
      occupied: !!rows.length,
      revision: v.input + v.options,
      selectionRevision: v.selection,
      title: active?.name,
      modes: ["append"],
    };
  }
  const incoming = receiver(
    ctx,
    () => ({ ...inspectInput(), blobs: rows.map((r) => r.blob) }),
    (s, mode) => add([s.data], "page.capture", mode === "replace", s.originLabel),
  );
  function remember() {
    history.push(snapshot());
    redo.length = 0;
    // 只引用不可变字节，不在撤销栈内存放画布或任务。超额时优先保留最近一次撤销。
    const seen = new Set();
    let total = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      for (const r of history[i].rows) {
        for (const b of [r.blob, r.result, r.previous?.result]) {
          if (b && !seen.has(b)) {
            total += b.size;
            seen.add(b);
          }
        }
      }
      if (total > LIMITS.batchBytes || history.length - i > LIMITS.historySteps) {
        history.splice(0, Math.min(i + 1, history.length - 1));
        break;
      }
    }
  }
  function changed(kind = "input") {
    error = "";
    ctx.changed(kind);
    ctx.setDirty(!!rows.length);
    if (pending) {
      pending.image.close();
      pending = null;
    }
  }
  function restore(from, to) {
    if (!from.length) return;
    to.push(snapshot());
    stopAll();
    const old = from.pop();
    rows = old.rows;
    active = rows.find((r) => r.id === old.id) ?? rows[0];
    changed();
    for (const r of rows) if (["Waiting", "Decoding", "Encoding"].includes(r.state)) process(r);
    draw();
  }
  function abort(r) {
    jobs.get(r)?.abort();
    jobs.delete(r);
  }
  function clearPreview() {
    previewTask?.abort();
    previewTask = null;
    preview?.before.close();
    preview?.after?.close();
    preview = null;
  }
  function stopAll() {
    for (const r of jobs.keys()) abort(r);
    clearPreview();
  }
  function warn(e) {
    if (!live()) return;
    error = t(e.code === "LIMIT_EXCEEDED" ? "Limit" : "Invalid");
    draw();
  }
  function add(blobs, from = "local", replace = false, label) {
    if (!live() || !blobs.length) return false;
    try {
      checkBatch([...(replace ? [] : rows.map((r) => r.blob)), ...blobs]);
    } catch (e) {
      warn(e);
      return false;
    }
    remember();
    if (replace) {
      stopAll();
      rows = [];
    }
    const fresh = blobs.map((blob) => ({
      id: ++serial,
      blob,
      from,
      label,
      name: blob.name ||
        t(from === "page.capture" ? "Capture" : from === "page.images" ? "Page" : "Local") + ".png",
      version: 1,
      state: "Waiting",
      options: defaults(),
      checked: false,
    }));
    rows.push(...fresh);
    active = fresh[0];
    changed();
    clearPreview();
    for (const r of fresh) process(r);
    draw();
    return true;
  }
  // 每张图有独立取消信号。重算先废弃旧输出，只有同版本的实际编码结果能进入下载清单。
  async function process(r) {
    abort(r);
    const controller = new AbortController();
    jobs.set(r, controller);
    const current = () => live() && jobs.get(r) === controller;
    r.state = "Waiting";
    r.result = null;
    r.checked = false;
    r.keep = false;
    r.failure = null;
    try {
      const result = await runImageTask(async (signal) => {
        signal.throwIfAborted();
        r.state = "Decoding";
        draw();
        const original = await decodeImage(r.blob, { signal });
        let scaled;
        try {
          signal.throwIfAborted();
          const { width, height, type, canvas } = original;
          r.width = width;
          r.height = height;
          r.type = type;
          r.alpha = hasAlpha(canvas);
          const o = r.options = { width, height, ...r.options };
          const jpeg = o.format === "jpeg" && r.alpha;
          r.state = "Encoding";
          draw();
          scaled = renderImage(canvas, {
            width: o.width,
            height: o.height,
            background: jpeg ? o.color : undefined,
          });
        } finally {
          original.close();
        }
        try {
          return await encodeImage(scaled.canvas, {
            type: "image/" + r.options.format,
            quality: r.options.quality / 100,
            signal,
          });
        } finally {
          scaled.close();
        }
      }, { signal: controller.signal });
      if (!current()) return;
      if (rows.reduce((n, x) => n + (x.result?.size || 0), result.size) > LIMITS.batchBytes) {
        throw diagnostic("LIMIT_EXCEEDED");
      }
      r.result = result;
      r.encoded = r.version;
      if (r.alpha && r.options.format === "jpeg" && !r.options.confirmed) r.state = "Alpha";
      else finish(r);
    } catch (e) {
      if (current()) {
        r.state = "Failed";
        r.failure = ({
          LIMIT_EXCEEDED: "Limit",
          UNSUPPORTED_TYPE: "Unsupported",
          ANIMATED_IMAGE: "Animated",
          IMAGE_LOCK_UNAVAILABLE: "Unavailable",
          IMAGE_UNAVAILABLE: "Unavailable",
          ALPHA_REQUIRED: "Fill",
          STALE_RESULT: "Stopped",
        })[e.code] || "Invalid";
      }
    } finally {
      if (current()) {
        jobs.delete(r);
        draw();
      }
    }
  }
  function finish(r) {
    r.state = r.result.size > r.blob.size ? "larger" : "ready";
    r.checked = r.state === "ready";
    r.previous = null;
  }
  function change(r, options) {
    if (r.alpha && options.format === "jpeg" && !options.confirmed && !r.previous) {
      r.previous = { ...r, previous: null };
    }
    if (options.format !== "jpeg") r.previous = null;
    r.options = options;
    r.version++;
    process(r);
  }
  function draft(key, value) {
    if (!active || jobs.has(active)) return;
    if (!active.draft) remember();
    active.draft = { ...active.draft, [key]: value };
    changed("options");
    paint();
  }
  function edit(patch) {
    const r = active;
    if (!r || jobs.has(r)) return;
    if (r.draft && !Object.keys(patch).some((k) => k in r.draft)) return;
    let options = { ...r.options, ...patch };
    try {
      if ("width" in patch || "height" in patch) {
        const key = "width" in patch ? "width" : "height";
        options = resize(r, key, patch[key]);
      } else if (patch.lock) options = resize({ ...r, options }, "width", options.width);
    } catch {
      error = t("Limit");
      paint();
      return;
    }
    if (patch.format || patch.color) options.confirmed = false;
    if (!r.draft) remember();
    delete r.draft;
    changed("options");
    change(r, options);
    draw();
  }
  function batch() {
    if (rows.some((r) => r.draft)) return;
    const pairs = [];
    try {
      for (const r of rows) {
        if (r !== active && r.width && !jobs.has(r) && r.state !== "Failed") {
          pairs.push([r, batchOptions(active, r)]);
        }
      }
    } catch (e) {
      warn(e);
      return;
    }
    if (!pairs.length) return;
    remember();
    changed("options");
    for (const [r, o] of pairs) change(r, o);
    draw();
  }
  function toggle(r, checked) {
    if (!ready(r)) return;
    remember();
    r.checked = checked;
    changed("options");
    draw();
  }
  function select(r) {
    if (!r || r === active) return;
    active = r;
    changed("selection");
    draw();
  }
  function action(key) {
    const r = active;
    if (!r) return;
    if (
      key === "confirm" && (!preview || preview.row !== r || preview.result !== r.result ||
        preview.version !== r.version || r.draft || !ui.visible(preview))
    ) return;
    if (key === "cancel") delete r.draft;
    if (key === "resetDraft") {
      delete r.draft;
      changed("options");
      draw();
      return;
    }
    if (key === "preview") {
      error = "";
      draw();
      return;
    }
    remember();
    changed("options");
    if (key === "stop") {
      abort(r);
      r.state = "Stopped";
    }
    if (key === "retry") {
      r.version++;
      process(r);
    }
    if (key === "confirm" && r.state === "Alpha") {
      r.options = { ...r.options, confirmed: true };
      finish(r);
    }
    if (key === "cancel" && r.previous) {
      abort(r);
      const version = r.version + 1;
      Object.assign(r, r.previous, { version, encoded: version });
      if (!r.result) process(r);
    }
    if (key === "keep") {
      r.options = { ...defaults(), format: r.type.split("/")[1], width: r.width, height: r.height };
      r.keep = true;
      r.version++;
      r.encoded = r.version;
      r.result = r.blob;
      r.state = "ready";
      r.checked = true;
    }
    draw();
  }
  function save() {
    if (!live() || !ready(active)) return false;
    return ctx.download(active.result, filename(active), active.result.type);
  }
  async function zip() {
    const list = files(rows);
    if (!live() || !list.length) return false;
    const before = ctx.revision();
    const same = () => {
      const now = files(rows);
      return live() && ctx.current(before) && list.length === now.length &&
        list.every((f, i) => f.path === now[i].path && f.blob === now[i].blob);
    };
    if (
      !await ctx.guard({
        title: t("List"),
        message: t("ReadyCount", { n: list.length }),
        preview: list.map((e) => e.path).join("\n"),
        confirm: t("Zip"),
      })
    ) return false;
    try {
      const blob = await archive(list, same);
      return !!blob && same() && ctx.download(blob, "images.zip", blob.type);
    } catch (e) {
      warn(e);
      return false;
    }
  }
  async function remove(all) {
    if (
      !rows.length ||
      !await ctx.guard({
        title: t(all ? "Clear" : "Remove"),
        message: all ? t("Discard") : active.name,
        confirm: t(all ? "Clear" : "Remove"),
        download: ready(active) ? save : undefined,
      })
    ) return;
    remember();
    const index = rows.indexOf(active);
    if (all) {
      stopAll();
      rows = [];
    } else {
      abort(active);
      rows.splice(index, 1);
    }
    active = rows[Math.min(index, rows.length - 1)];
    changed();
    draw();
  }
  // 预览仅为当前项持有两份画布，右侧来自重新解码的实际输出，包括待确认 JPEG。
  async function show(r) {
    const controller = new AbortController();
    const { signal } = controller;
    const { version, result } = r;
    const task = previewTask = { row: r, version, result, abort: () => controller.abort() };
    let before, after;
    try {
      await runImageTask(async (signal) => {
        before = await decodeImage(r.blob, { signal });
        after = await decodeImage(result, { signal });
      }, { signal });
      if (
        signal.aborted || !live() || active !== r || r.version !== version || r.result !== result
      ) return;
      preview = { before, after, row: r, result, version };
      before = after = null;
    } catch (e) {
      if (!signal.aborted) error = t(e.code === "LIMIT_EXCEEDED" ? "Limit" : "Unavailable");
    } finally {
      before?.close();
      after?.close();
      if (previewTask === task) {
        previewTask = null;
        paint();
      }
    }
  }
  function draw() {
    if (!live()) return;
    const current = preview || previewTask;
    if (
      current &&
      (current.row !== active || current.result !== active?.result ||
        current.version !== active?.version)
    ) clearPreview();
    if (active?.result && !preview && !previewTask) show(active);
    paint();
  }
  function paint() {
    if (live()) {
      ui.render({
        rows,
        active,
        preview,
        pending,
        fetching,
        error,
        undo: !!history.length,
        redo: !!redo.length,
      });
    }
  }
  async function page(op) {
    if (fetching || pending || !live()) return;
    const job = ctx.startJob();
    fetching = true;
    error = "";
    paint();
    let image;
    try {
      const data = await source[op]({ signal: job.signal, valid: job.current });
      if (!job.current()) return;
      if (!data) {
        if (ctx.params.get("source") === "page" || op === "pull") error = t("Expired");
        return;
      }
      const { blob, width, height } = data;
      checkBatch([...rows.map((r) => r.blob), blob]);
      image = await runImageTask((sig) => decodeImage(blob, { signal: sig }), {
        signal: job.signal,
      });
      if (!job.current()) return;
      if (image.type !== "image/png" || image.width !== width || image.height !== height) {
        throw diagnostic("INVALID_INPUT");
      }
      pending = { image, blob, job };
      image = null;
    } catch (e) {
      if (job.current()) {
        error = e.code === "LIMIT_EXCEEDED" ? t("Limit") : source.message(e) + " " + t("Expired");
      }
    } finally {
      image?.close();
      fetching = false;
      paint();
    }
  }
  function decide(yes) {
    const p = pending;
    if (!p) return;
    pending = null;
    p.image.close();
    if (yes && p.job.current() && live() && ctx.canHandoff("image.compress")) {
      add([p.blob], "page.images");
    } else {
      if (yes) error = t("Expired");
      paint();
    }
  }
  const undo = () => restore(history, redo), forward = () => restore(redo, history);
  const ui = createView(ctx, t, {
    add,
    select,
    toggle,
    edit,
    draft,
    action,
    batch,
    remove,
    save,
    zip,
    undo,
    forward,
    decide,
    page: () => page("pull"),
    cancelPage: () => {
      ctx.cancelJob();
      error = t("Stopped");
      paint();
    },
  });
  const listen = (el, key, fn) => el.addEventListener(key, fn, { signal: ctx.signal });
  listen(document, "paste", (e) => {
    if (!live() || document.querySelector("dialog[open]")) return;
    const blobs = Array.from(e.clipboardData?.files || []);
    if (blobs.length) {
      e.preventDefault();
      add(blobs);
    }
  });
  listen(ctx.board, "dragover", (e) => e.preventDefault());
  listen(ctx.board, "drop", (e) => {
    e.preventDefault();
    if (live()) add(Array.from(e.dataTransfer.files));
  });
  listen(document, "keydown", (e) => {
    if (!live() || document.querySelector("dialog[open]") || e.defaultPrevented) return;
    if (e.isComposing) return;
    // 按住撤销、确认或取消不能跨越多次事务。滑块、数字输入及下拉选择仍由浏览器连续调节。
    const historyKey = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" &&
      e.target.type !== "number";
    const buttonKey = (e.key === "Enter" || e.key === " ") &&
      e.target.matches?.("button[data-s20]");
    if (e.repeat && (historyKey || buttonKey || e.key === "Escape")) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape") {
      if (pending) decide(false);
      else if (fetching) {
        ctx.cancelJob();
        error = t("Stopped");
        paint();
      } else if (active?.draft) action("resetDraft");
      else if (active?.state === "Alpha") action("cancel");
      else if (jobs.has(active)) action("stop");
      else return;
      e.preventDefault();
    }
    if (historyKey) {
      e.preventDefault();
      if (e.shiftKey) forward();
      else undo();
    }
  });
  function suspend() {
    paused = true;
    ctx.cancelJob();
    source.cancel();
    incoming.releasePending();
    pending?.image.close();
    pending = null;
    ui.release(disposed);
    for (const r of jobs.keys()) r.state = "Stopped";
    stopAll();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    suspend();
    source.dispose();
    history.length = redo.length = rows.length = 0;
    active = null;
    ctx.board.replaceChildren();
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  draw();
  if (ctx.params.get("source") === "page") page("receive");
  return {
    ...incoming,
    inspectInput,
    get busy() {
      return !!pending || fetching || rows.some((r) => r.draft);
    },
    get dirty() {
      return !!rows.length;
    },
    download: save,
    suspend,
    resume() {
      paused = false;
      draw();
    },
    dispose,
  };
}
