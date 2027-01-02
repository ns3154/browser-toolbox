// SPDX-License-Identifier: GPL-3.0-or-later
import { createPageSource } from "../shared/page/page_source.js";
import {
  decodeImage,
  encodeImage,
  imagePoint,
  pixelBudget,
  runImageTask,
  samplePixel,
} from "../shared/image/index.js";
import { describe, fromHex } from "./color.js";
import { receiver } from "./receive.js";

export function mount(ctx) {
  const { node, button } = ctx;
  const t = (key, values) => ctx.t("studio19" + key, values);
  const page = createPageSource({ toolId: "color.pick", signal: ctx.signal });
  let current,
    previous,
    history = [],
    selected,
    cleared,
    active = false,
    disposed = false,
    busy = false;
  let fileKind, chooser, operation;
  const btn = (key, fn, options = {}) => {
    const el = button(t(key), fn, options);
    el.classList.add("s19-" + key.toLowerCase());
    return el;
  };
  const stage = node("section", "s19-stage"), aside = node("section", "s19-inspector");
  const empty = node("div", "s19-empty", t("Hint")), picture = node("div", "s19-picture");
  const loupe = node("div", "s19-loupe"),
    lens = node("canvas"),
    coord = node("output", "s19-coord");
  const release = pixelBudget.reserve(9, 9);
  lens.width = lens.height = 9;
  lens.setAttribute("aria-hidden", "true");
  loupe.append(lens);
  const file = node("input", "s19-file");
  file.type = "file";
  file.hidden = true;
  file.accept = "image/png,image/jpeg,image/webp";
  file.setAttribute("aria-label", t("Local"));
  const pageBtn = btn("Page", () => openImage("Page"));
  const shot = btn("Shot", () => choose("Shot")), local = btn("Local", () => choose("Local"));
  const system = btn("System", pickSystem, { small: true });
  const next = btn("Next", () => {
    if (current) {
      active = true;
      current.frame.canvas.focus();
      move(current.x, current.y);
    } else choose("Local");
  }, { primary: true });
  const stopBtn = btn("Stop", () => stop(true));
  const undo = btn("Undo", () => {
    if (!previous || busy) return;
    const old = previous;
    previous = null;
    current.frame.close();
    current = old;
    display();
  }, { small: true });
  const tools = node("div", "s19-tools");
  tools.append(system, undo);
  const sources = node("div", "s19-sources");
  sources.append(pageBtn, shot, local);
  ctx.actions.append(sources, next, stopBtn, file);
  const fallback = node("div", "s19-fallback"), why = node("strong");
  fallback.append(
    why,
    btn("Shot", () => choose("Shot"), { primary: true }),
    btn("Local", () => choose("Local")),
  );
  fallback.hidden = true;
  stage.append(empty, picture, loupe, coord, tools, fallback);
  const result = node("div", "s19-result"),
    hero = node("div", "s19-hero"),
    hex = node("strong"),
    contrast = node("span");
  hero.append(hex, contrast);
  const raw = node("div", "s19-raw"),
    alpha = node("label", "s19-alpha"),
    base = node("input"),
    mix = node("span");
  base.type = "color";
  base.value = "#ffffff";
  alpha.append(t("Base"), base, mix);
  base.oninput = () => {
    ctx.changed("options");
    renderResult();
  };
  result.append(hero, raw, alpha);
  const formats = ["hex", "rgb", "hsl"].map((key) => {
    const row = node("div", "s19-format"), code = node("code");
    const copyBtn = btn("Copy", () => copy(code.textContent), { small: true });
    copyBtn.setAttribute("aria-label", t("Copy") + " " + key.toUpperCase());
    row.append(node("b", "", key.toUpperCase()), code, copyBtn);
    result.append(row);
    return code;
  });
  const title = node("div", "s19-title"),
    list = node("div", "s19-list"),
    note = node("div", "s19-note");
  const clear = btn("Clear", async () => {
    if (busy || !history.length) return;
    const v = ctx.revision();
    if (
      await ctx.guard({
        title: t("Clear"),
        message: t("CheckClear"),
        confirm: t("Clear"),
        download: exportColors,
      }) && ctx.current(v)
    ) {
      cleared = { history, selected };
      history = [];
      selected = null;
      changed();
      restore.focus();
    }
  }, { small: true, variant: "ghost" });
  const restore = btn("Restore", () => {
    if (!cleared || history.length) return;
    ({ history, selected } = cleared);
    cleared = null;
    changed();
    clear.focus();
  }, { small: true });
  title.append(node("strong", "", t("History")), clear, restore);
  aside.append(result, title, list, note);
  ctx.board.classList.add("s19-board");
  ctx.board.append(stage, aside);
  const receive = receiver(ctx, inspectInput, install);
  function inspectInput() {
    const v = ctx.revision();
    return {
      busy: busy || !!chooser || disposed,
      occupied: !!current || history.length > 0,
      dirty: !!history.length,
      revision: v.input + v.options,
      selectionRevision: v.selection,
    };
  }
  function exportColors() {
    return ctx.download(
      history.map((item) => {
        const c = describe(item.rgba, base.value);
        return [
          t(item.kind),
          item.x ?? "",
          item.y ?? "",
          c.hex,
          c.rgb,
          c.hsl,
          base.value,
          c.composite,
          c.ratio,
        ].join("\t");
      }).join("\n"),
      "colors.txt",
    );
  }
  async function download() {
    if (!current) return history.length > 0 && exportColors();
    const old = current, v = ctx.revision();
    try {
      const png = await runImageTask((signal) => encodeImage(old.frame.canvas, { signal }), {
        signal: ctx.signal,
      });
      return ctx.current(v) && current === old && ctx.download(png, "sample.png", "image/png");
    } catch {
      return false;
    }
  }
  async function copy(text) {
    const v = ctx.revision();
    let ok = false;
    try {
      ok = await ctx.copy(text);
    } catch { /* 用户可手动选择原值。 */ }
    if (ctx.current(v)) ctx.toast(t(ok ? "Copied" : "CopyError"), !ok);
  }
  function renderResult() {
    result.hidden = !selected;
    if (!selected) {
      ctx.status(t("Hint"));
      return;
    }
    const c = describe(selected.rgba, base.value);
    hero.style.backgroundColor = c.composite;
    hero.style.color = c.ink;
    hex.textContent = c.hex;
    const ratio = c.ratio.toFixed(1) + " : 1";
    contrast.textContent = t("Contrast", { ratio, grade: t(c.grade) });
    raw.textContent = t("Raw", { ratio: c.ratio.toFixed(4), grade: t(c.grade) });
    alpha.hidden = selected.rgba[3] === 255;
    mix.textContent = base.value.toUpperCase() + " → " + c.composite + " · α " + selected.rgba[3] +
      "/255";
    [formats[0].textContent, formats[1].textContent, formats[2].textContent] = [
      c.hex,
      c.rgb,
      c.hsl,
    ];
    ctx.status([c.hex, c.rgb, c.hsl, ratio].join(" · "), { ok: true });
  }
  function renderHistory() {
    list.replaceChildren();
    for (const item of history) {
      const color = describe(item.rgba).hex;
      const row = node("div", "s19-row"), sw = node("span", "s19-sw");
      sw.style.backgroundColor = color;
      const loc = t(item.kind) + (item.x === undefined ? "" : " (" + item.x + ", " + item.y + ")");
      const pick = button("", () => selectItem(false), { small: true, title: loc });
      pick.append(sw, node("code", "", color));
      pick.setAttribute("aria-label", loc + " " + color);
      const action = btn(item === selected ? "Copy" : "SelectCopy", () => selectItem(true), {
        small: true,
      });
      const selectItem = (withCopy) => {
        if (item !== selected) {
          selected = item;
          ctx.changed("selection");
          renderResult();
          renderHistory();
          list.children[history.indexOf(item)].querySelector(withCopy ? ".s19-copy" : "button")
            .focus();
        }
        if (withCopy) copy(color);
      };
      pick.setAttribute("aria-pressed", String(item === selected));
      row.append(pick);
      if (item === selected) row.append(node("span", "s19-tag", t("Selected")));
      row.append(action);
      list.append(row);
    }
    note.textContent = t("Keep", { count: history.length });
    why.textContent = t("Fallback", { count: history.length });
    restore.hidden = !cleared;
    clear.hidden = !!cleared;
    clear.disabled = !history.length;
  }
  function changed() {
    ctx.changed();
    ctx.setDirty(!!history.length);
    renderResult();
    renderHistory();
    controls();
  }
  function record(item) {
    history.push(item);
    selected = item;
    cleared = null;
    active = false;
    changed();
    list.scrollTop = list.scrollHeight;
  }
  function controls() {
    for (
      const el of [pageBtn, shot, local, system, next, undo, ...fallback.querySelectorAll("button")]
    ) el.disabled = busy;
    aside.inert = busy;
    stopBtn.hidden = !busy;
    next.hidden = busy;
    undo.hidden = !previous;
    empty.hidden = !!current;
    picture.hidden = !current;
    for (const [el, key] of [[pageBtn, "Page"], [shot, "Shot"], [local, "Local"]]) {
      el.setAttribute("aria-pressed", String(current?.kind === key));
    }
    next.textContent = t(current ? "Next" : "Local");
    loupe.hidden = coord.hidden = !current;
  }
  function showPoint() {
    if (!current) return;
    loupe.hidden = coord.hidden = false;
    const { x, y, frame: { canvas, width, height } } = current;
    const rgba = samplePixel(canvas, x, y);
    const g = lens.getContext("2d");
    g.clearRect(0, 0, 9, 9);
    g.drawImage(canvas, 4 - x, 4 - y);
    const box = canvas.getBoundingClientRect(), host = stage.getBoundingClientRect();
    const left = box.left - host.left + (x + .5) * box.width / width;
    const top = box.top - host.top + (y + .5) * box.height / height;
    const cx = Math.max(68, Math.min(host.width - 68, left));
    const cy = Math.max(68, Math.min(host.height - 98, top));
    loupe.style.left = cx + "px";
    loupe.style.top = cy + "px";
    coord.style.left = Math.max(0, Math.min(host.width - 174, cx - 62)) + "px";
    coord.style.top = Math.max(0, Math.min(host.height - 30, cy + 72)) + "px";
    coord.textContent = "(" + x + ", " + y + ") · " + describe(rgba).hex;
    canvas.setAttribute("aria-label", t(current.kind) + " " + coord.textContent + " " + t("Keys"));
    ctx.stats(t(current.kind) + " · " + width + " × " + height, t(active ? "Keys" : "Locked"));
    return rgba;
  }
  function move(x, y, lock = false) {
    if (busy || !current) return;
    const p = current;
    x = Math.max(0, Math.min(Math.floor(x), p.frame.width - 1));
    y = Math.max(0, Math.min(Math.floor(y), p.frame.height - 1));
    if (p.x !== x || p.y !== y) {
      p.x = x;
      p.y = y;
      ctx.changed("selection");
    }
    active = !lock;
    try {
      const rgba = showPoint();
      if (lock) record({ kind: p.kind, rgba, x, y });
    } catch {
      active = false;
      ctx.status(t("Bad"), { error: true });
    }
  }
  // 外壳在根节点捕获点击时收起提示，居中画布会移动。只为同一次点击保留移动前的显示框。
  const clickBoxes = new WeakMap();
  function rememberBox(event) {
    const canvas = current?.frame.canvas;
    if (canvas && event.target === canvas) clickBoxes.set(event, canvas.getBoundingClientRect());
  }
  picture.ownerDocument.addEventListener("click", rememberBox, true);
  function pointer(event) {
    if (!current || busy || event.type === "pointermove" && !active) return;
    const canvas = current.frame.canvas;
    if (event.target !== canvas) return;
    const box = clickBoxes.get(event) ?? canvas.getBoundingClientRect();
    const p = imagePoint(canvas, box, event.clientX, event.clientY);
    if (p) move(p.x, p.y, event.type === "click");
  }
  picture.addEventListener("pointermove", pointer);
  picture.addEventListener("click", pointer);
  picture.addEventListener("keydown", (event) => {
    if (!current || busy || event.altKey || event.ctrlKey || event.metaKey) return;
    const delta = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
      Enter: [0, 0],
      " ": [0, 0],
    }[event.key];
    if (!delta) return;
    event.preventDefault();
    if (event.repeat && !delta[0] && !delta[1]) return;
    move(current.x + delta[0], current.y + delta[1], !delta[0] && !delta[1]);
  });
  function display() {
    const c = current.frame.canvas;
    c.className = "s19-image";
    c.tabIndex = 0;
    c.setAttribute("role", "application");
    picture.replaceChildren(c);
    active = true;
    fallback.hidden = true;
    changed();
    move(current.x, current.y);
    c.focus({ preventScroll: true });
  }
  function install(frame, kind) {
    previous?.frame.close();
    previous = current;
    current = { frame, kind, x: Math.floor(frame.width / 2), y: Math.floor(frame.height / 2) };
    display();
  }
  const resize = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => {
      if (current && !disposed && ctx.isCurrent() && stage.clientWidth) {
        try {
          showPoint();
        } catch {
          ctx.status(t("Bad"), { error: true });
        }
      }
    })
    : null;
  resize?.observe(stage);
  function choose(kind) {
    receive.cancel();
    fileKind = kind;
    chooser = ctx.revision();
    file.value = "";
    file.click();
  }
  file.oncancel = () => {
    chooser = null;
  };
  file.onchange = () => {
    const source = file.files?.[0];
    file.value = "";
    const v = chooser;
    chooser = null;
    if (source && v && ctx.current(v)) openImage(fileKind, source);
  };
  function begin() {
    receive.cancel();
    busy = true;
    active = false;
    controls();
    stopBtn.focus();
    operation = ctx.startJob();
    ctx.status(t("Loading"));
    return operation;
  }
  function end(job) {
    if (operation === job) {
      operation = null;
      busy = false;
      controls();
    }
  }
  function stop(notify) {
    operation?.cancel();
    page.cancel();
    receive.cancel();
    operation = null;
    chooser = null;
    busy = false;
    active = false;
    controls();
    if (notify) {
      ctx.status(t("Cancelled"), { warning: true });
      ctx.stats(t("Keep", { count: history.length }));
      (current?.frame.canvas ?? local).focus();
    }
  }
  ctx.root.addEventListener("keydown", (e) => {
    if (
      e.key === "Escape" && !e.defaultPrevented && (busy || active) &&
      !document.querySelector("dialog[open]")
    ) {
      e.preventDefault();
      stop(true);
    }
  });
  function unavailable() {
    fallback.hidden = false;
    active = !!current;
    ctx.status(why.textContent, { warning: true });
  }
  async function pickSystem() {
    if (busy) return;
    const job = begin();
    try {
      const { sRGBHex } = await new globalThis.EyeDropper().open({ signal: job.signal });
      if (job.current()) {
        const rgba = fromHex(sRGBHex);
        end(job);
        fallback.hidden = true;
        record({ rgba, kind: "System" });
        system.focus();
      }
    } catch (error) {
      if (job.current()) {
        if (error.name === "AbortError") {
          stop(true);
          system.focus();
        } else unavailable();
      }
    } finally {
      const focus = operation === job;
      end(job);
      if (focus && ctx.isCurrent()) system.focus();
    }
  }
  async function openImage(kind, input) {
    if (busy) return;
    const before = ctx.revision();
    let frame, job;
    try {
      if (
        current &&
        !await ctx.guard({
          title: t("Replace"),
          message: t("CheckReplace"),
          confirm: t("Replace"),
          download,
        })
      ) return;
      if (!ctx.current(before) || busy) return;
      job = begin();
      // P 在原网页确认期间不占用图像锁，收到授权的 PNG 后再排队。
      const part = input
        ? null
        : await page.request({ scope: "visible", signal: job.signal, valid: job.current });
      if (!job.current()) return;
      if (
        !input &&
        (!part?.complete || part.code || part.startRow !== 1 || part.endRow !== part.height ||
          part.totalRows !== part.height || part.remaining !== 0 ||
          part.blob?.type !== "image/png" ||
          !Number.isSafeInteger(part.width) || !Number.isSafeInteger(part.height) ||
          part.width < 1 || part.height < 1 || part.width > 8192 || part.height > 8192 ||
          part.width * part.height > 16777216)
      ) throw { code: "SOURCE_CHANGED" };
      frame = await runImageTask(async (signal) => {
        const decoded = await decodeImage(input ?? part.blob, { signal });
        if (
          part && (!part.complete || part.width !== decoded.width || part.height !== decoded.height)
        ) {
          decoded.close();
          throw { code: "SOURCE_CHANGED" };
        }
        return decoded;
      }, { signal: job.signal });
      if (!job.current()) return;
      end(job);
      install(frame, kind);
      frame = null;
    } catch (error) {
      if (job ? !job.current() : !ctx.current(before)) return;
      if (error.code === "CANCELLED" || error.name === "AbortError") {
        stop(true);
        return;
      }
      const key = ({
        LIMIT_EXCEEDED: "Limit",
        IMAGE_LOCK_UNAVAILABLE: "Lock",
        ANIMATED_IMAGE: "Animated",
        UNSUPPORTED_TYPE: "Bad",
        IMAGE_UNAVAILABLE: "Bad",
        INVALID_INPUT: "Bad",
      })[error.code];
      if (!input) unavailable();
      ctx.status(key ? t(key) : input ? t("Bad") : page.message(error), { error: true });
    } finally {
      frame?.close();
      if (job) end(job);
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    stop(false);
    picture.ownerDocument.removeEventListener("click", rememberBox, true);
    resize?.disconnect();
    page.dispose();
    current?.frame.close();
    previous?.frame.close();
    current =
      previous =
      cleared =
      selected =
        null;
    history = [];
    lens.width = lens.height = 0;
    release();
    stage.replaceChildren();
    aside.replaceChildren();
    ctx.actions.replaceChildren();
    ctx.status("");
    ctx.stats();
  }
  ctx.signal.addEventListener("abort", dispose, { once: true });
  controls();
  renderHistory();
  renderResult();
  return {
    inspectInput,
    download,
    prepareInput: receive.prepareInput,
    acceptInput: receive.acceptInput,
    get dirty() {
      return !!history.length;
    },
    get busy() {
      return busy || !!chooser;
    },
    suspend: () => stop(false),
    resume: () => {
      if (current) showPoint();
    },
    dispose,
  };
}
