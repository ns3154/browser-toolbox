// SPDX-License-Identifier: GPL-3.0-or-later
import { createPageSource } from "../shared/page/page_source.js";
import { crop, plain, readDocument } from "./snapshot.js";
import { article, search } from "./article.js";

export function mount(ctx) {
  return createReader(ctx, createPageSource({ toolId: "page.read", signal: ctx.signal }));
}
export function createReader(ctx, page) {
  const { root, board, header, left, center, actions, node, signal } = ctx;
  const t = (key, values) => ctx.t("studio16" + key, values);
  const receipts = new Set();
  let state = null, prior = null, pending = null, active = true, disposed = false, sending = false;
  let revision = 0, selectionRevision = 0, epoch = 0, pictures = Promise.resolve(), busy = false;
  const live = () => active && !disposed && ctx.isCurrent() && !signal.aborted;
  const report = (e) => {
    if (live()) ctx.toast(page.message(e), true);
  };
  function button(id, label, run, primary = false) {
    const b = ctx.button(label, () => {
      if (live() && !b.disabled) Promise.resolve().then(run).catch(report);
    }, { primary });
    b.dataset.s16 = id;
    return b;
  }
  const bar = node("div", "s16-progress");
  header.after(bar);
  const tools = node("div", "s16-tools"),
    menu = node("div", "s16-menu"),
    wrap = node("div", "s16-wrap");
  const start = node("div", "s16-start"),
    intro = node("div", "s16-intro"),
    warning = node("div", "s16-warning");
  const scroll = node("div", "s16-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("aria-label", t("Body"));
  warning.setAttribute("role", "status");
  const open = button("page", t("Page"), () => load("page"), true);
  const selected = button("selection", t("Selection"), () => load("selection"));
  const stop = button("stop", t("Stop"), () => page.cancel());
  const undo = button("undo", t("Undo"), () => swap(prior, true));
  const restore = button("restore", t("Restore"), () => locate(false));
  const locateButton = button("locate", "← " + t("Locate"), () => locate(true));
  const line = button("line", "", () => {
    spacing = (spacing + 1) % 3;
    style();
  });
  const chapterSelect = node("select");
  chapterSelect.dataset.s16 = "headings";
  chapterSelect.setAttribute("aria-label", t("Headings"));
  chapterSelect.onchange = () => {
    const id = Number(chapterSelect.value);
    state.positions.get(id)?.scrollIntoView?.({ block: "start" });
    current(id);
    closeTools();
  };
  const more = button("more", "⋯", toggleTools);
  more.setAttribute("aria-label", t("Settings"));
  const crumb = left.querySelector(".crumb");
  left.append(locateButton, more);
  tools.append(chapterSelect, line, restore, open, selected, undo, stop);
  intro.append(node("h2", "", t("Body")), node("p", "", t("Choose")));
  start.append(intro, tools);
  board.classList.add("s16-board");
  board.append(start, warning, scroll);
  let size = 14.5, width = 1, spacing = 1;
  const smaller = button("smaller", "A-", () => {
    size = Math.max(12, size - 1);
    style();
  });
  const bigger = button("larger", "A+", () => {
    size = Math.min(28, size + 1);
    style();
  });
  smaller.setAttribute("aria-label", t("Smaller"));
  bigger.setAttribute("aria-label", t("Larger"));
  const wide = button("width", "", () => {
    width = (width + 1) % 3;
    style();
  });
  const themes = ctx.segments(
    t("Theme"),
    ["Light", "Paper", "Dark"].map((k) => [k, t(k)]),
    "Paper",
    (value) => root.dataset.paper = value,
  );
  root.dataset.paper = "Paper";
  function style() {
    scroll.style.setProperty("--s16-size", size + "px");
    scroll.style.setProperty("--s16-width", [610, 760, 980][width] + "px");
    scroll.style.setProperty("--s16-line", [1.45, 1.72, 2.1][spacing]);
    wide.textContent = t(["Narrow", "Medium", "Wide"][width]);
    line.textContent = t("Spacing", { n: [1.45, 1.72, 2.1][spacing] });
    smaller.disabled = size <= 12;
    bigger.disabled = size >= 28;
    progress();
  }
  const find = button("search", t("Find"), () => toggleFind(findBox.hidden));
  const copy = button("copy", "", async () => {
    if (state?.text && !await ctx.copy(state.text) && live()) ctx.toast(t("Failed"), true);
  });
  center.append(smaller, bigger, wide, themes.element, find, copy);
  const findBox = node("div", "s16-find"), query = node("input"), hits = node("output");
  query.type = "search";
  query.setAttribute("aria-label", t("Find"));
  query.maxLength = 512;
  const prev = button("prev", t("Prev"), () => match(-1)),
    next = button("next", t("Next"), () => match(1));
  findBox.append(query, hits, prev, next, button("close", t("Close"), () => toggleFind(false)));
  findBox.hidden = true;
  bar.after(findBox);
  function toggleFind(show) {
    findBox.hidden = !show;
    find.setAttribute("aria-expanded", String(show));
    if (show) {
      query.focus();
      match(0);
    } else {
      clearHit();
      find.focus();
    }
  }
  function clearHit() {
    globalThis.CSS?.highlights?.delete("s16-find");
    state?.hitElement?.classList.remove("s16-hit");
  }
  function match(direction) {
    if (!state) return;
    clearHit();
    state.query = query.value;
    const hit = search(
      state.paper,
      state.query,
      direction ? state.hit?.start ?? -1 : -1,
      direction < 0,
    );
    state.hit = hit;
    hits.textContent = hit ? hit.index + " / " + hit.count : query.value ? t("NoMatch") : "";
    prev.disabled = next.disabled = !hit;
    if (!hit) return;
    const el = state.hitElement = hit.range.startContainer.parentElement;
    if (globalThis.CSS?.highlights && globalThis.Highlight) {
      CSS.highlights.set("s16-find", new Highlight(hit.range));
    } else el.classList.add("s16-hit");
    el.scrollIntoView?.({ block: "center" });
  }
  query.oninput = (e) => {
    if (!e.isComposing) match(0);
  };
  query.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) match(e.shiftKey ? -1 : 1);
  };
  const send = button("send", t("Send") + " ▾", () => toggleMenu(menu.hidden), true);
  const chapter = button("chapter", "", () => deliver("chapter"));
  const full = button("full", "", () => deliver("full"));
  const chosen = button("selected", "", () => deliver("selected"));
  menu.append(chapter, full, chosen);
  menu.hidden = true;
  wrap.append(send, menu);
  actions.append(wrap);
  function toggleMenu(show) {
    menu.hidden = !show;
    send.setAttribute("aria-expanded", String(show));
    if (show) {
      closeTools();
      ranges();
      menu.querySelector("button:enabled")?.focus({ preventScroll: true });
    }
  }
  function closeTools() {
    if (state && !busy) tools.hidden = true;
    more.setAttribute("aria-expanded", String(!tools.hidden));
  }
  function toggleTools() {
    if (!state || busy) return;
    toggleMenu(false);
    tools.hidden = !tools.hidden;
    more.setAttribute("aria-expanded", String(!tools.hidden));
    if (!tools.hidden) crumb.querySelector(".studio-catalog").focus();
  }
  function ranges() {
    const count = Array.from(state?.text || "").length;
    copy.disabled = !count;
    copy.textContent = t("Copy", { n: count });
    const doc = state?.doc;
    const h = doc?.headings.find((x) => x.id === state.current);
    function item(b, title, detail, disabled) {
      b.disabled = disabled;
      b.replaceChildren(node("span", "", title), node("small", "", detail));
    }
    item(
      chapter,
      h ? t("Chapter", { title: plain(h) }) : t("NoChapter"),
      t("Keep"),
      !h || doc.scope === "selection",
    );
    item(full, t("Full"), t(doc?.full ? "Include" : "Authorize"), !doc?.full);
    item(chosen, t("Selected"), t("Chars", { n: count }), !state?.text.trim());
    send.disabled = busy || sending || [chapter, full, chosen].every((b) => b.disabled);
    wrap.hidden = !doc || !ctx.canHandoff("page.markdown");
  }
  function changed() {
    selectionRevision++;
    ctx.changed("selection");
  }
  function current(id) {
    if (!state || state.doc.scope === "chapter" || id === state.current) return;
    state.current = id;
    chapterSelect.value = String(id);
    changed();
    ranges();
  }
  function progress() {
    const total = scroll.scrollHeight - scroll.clientHeight;
    const n = state
      ? total > 0 ? Math.max(0, Math.min(100, Math.round(100 * scroll.scrollTop / total))) : 100
      : 0;
    bar.style.width = n + "%";
    ctx.stats(...(state ? [t("Progress", { n })] : []));
  }
  function onScroll() {
    if (!state || !live()) return;
    state.scroll = scroll.scrollTop;
    progress();
    if (busy || sending || state.text) return;
    const top = scroll.getBoundingClientRect().top + 60;
    const list = state.doc.headings;
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (state.positions.get(list[mid].id).getBoundingClientRect().top <= top) lo = mid + 1;
      else hi = mid;
    }
    if (lo) current(list[lo - 1].id);
  }
  scroll.onscroll = onScroll;
  const resize = globalThis.ResizeObserver ? new ResizeObserver(progress) : null;
  resize?.observe(scroll);
  function selection() {
    if (!live() || !state || document.querySelector("dialog[open]")) return;
    const s = document.getSelection();
    const inside = s?.rangeCount === 1 &&
      state.paper.contains(s.getRangeAt(0).commonAncestorContainer);
    if (!inside && document.activeElement !== scroll && !state.paper.contains(s?.anchorNode)) {
      return;
    }
    const range = inside && !s.isCollapsed ? s.getRangeAt(0) : null;
    const text = range ? s.toString().replace(/\r\n?/g, "\n") : "";
    if (
      text === state.text &&
      (!range ||
        state.range && range.compareBoundaryPoints(0, state.range) === 0 &&
          range.compareBoundaryPoints(2, state.range) === 0)
    ) return;
    // 浏览器在宿主移除整棵工作台 DOM 时会折叠活 Range，额外保留原始节点端点。
    state.range = range?.cloneRange();
    state.bookmark = range &&
      [range.startContainer, range.startOffset, range.endContainer, range.endOffset];
    state.text = text;
    const block = range?.startContainer.parentElement?.closest("[data-block]");
    state.selectedId = block ? Number(block.dataset.block) : null;
    if (state.selectedId) {
      const at = state.doc.data.blocks.findIndex((b) => b.id === state.selectedId);
      const h = state.doc.data.blocks.slice(0, at + 1).findLast((b) => b.kind === "heading");
      if (h) current(h.id);
    }
    changed();
    ranges();
  }
  document.addEventListener("selectionchange", selection, { signal });
  function restoreSelection() {
    if (!state?.bookmark) return;
    const [a, from, b, to] = state.bookmark;
    if (!state.paper.contains(a) || !state.paper.contains(b)) return;
    const range = document.createRange();
    range.setStart(a, from);
    range.setEnd(b, to);
    state.range = range;
    const s = document.getSelection();
    s.removeAllRanges();
    s.addRange(state.range.cloneRange());
  }
  async function deliver(mode) {
    if (sending || !state || busy || !ctx.canHandoff("page.markdown")) return;
    toggleMenu(false);
    send.focus();
    sending = true;
    try {
      const data = crop(state.doc, mode, {
        id: mode === "chapter" ? state.current : null,
        text: state.text,
        sourceLabel: t("Source"),
      });
      const originLabel = t(({ chapter: "Section", full: "Full", selected: "Selected" })[mode]);
      ranges();
      const result = await ctx.handoff("page.markdown", { kind: "snapshot", data, originLabel });
      if (live() && !result.ok) {
        restoreSelection();
        if (result.code !== "CANCELLED") ctx.toast(t("Failed"), true);
      }
    } catch (error) {
      if (live()) {
        restoreSelection();
        ctx.toast(error?.code === "LIMIT_EXCEEDED" ? page.message(error) : t("Failed"), true);
      }
    } finally {
      sending = false;
      if (live()) ranges();
    }
  }
  function refresh() {
    // 启动时保留共用导航，读入正文后移至更多工具，避免与阅读控制条争宽。
    const destination = state ? tools : left;
    if (crumb.parentElement !== destination) destination.prepend(crumb);
    header.classList.toggle("bt-header", !state);
    header.classList.toggle("reader-bar", !!state);
    ctx.localNote.hidden = !!state;
    intro.hidden = !!state;
    scroll.hidden = !state;
    center.hidden = !state;
    start.classList.toggle("s16-loaded", !!state);
    warning.hidden = !state?.doc.uncertain;
    warning.textContent = warning.hidden ? "" : t("Incomplete");
    tools.hidden = !!state && !busy && warning.hidden;
    more.hidden = !state;
    more.setAttribute("aria-expanded", String(!tools.hidden));
    undo.hidden = !prior;
    undo.textContent = t(prior?.redo ? "Redo" : "Undo");
    locateButton.hidden = restore.hidden = !state?.doc.sourceId;
    open.disabled =
      selected.disabled =
      undo.disabled =
      restore.disabled =
      locateButton.disabled =
        busy;
    stop.hidden = !busy;
    chapterSelect.hidden = !state?.doc.headings.length;
    chapterSelect.replaceChildren();
    for (const h of state?.doc.headings ?? []) {
      const option = node("option", "", plain(h).slice(0, 150));
      option.value = h.id;
      chapterSelect.append(option);
    }
    chapterSelect.value = String(state?.current);
    ctx.status(
      t(
        busy
          ? "Loading"
          : !state
          ? "Choose"
          : state.doc.uncertain
          ? "Incomplete"
          : state.doc.scope === "page"
          ? "Filtered"
          : state.doc.scope === "chapter"
          ? "Section"
          : "Selection",
      ),
      { warning: !!state?.doc.uncertain },
    );
    ranges();
    progress();
  }
  function release(view) {
    if (!view) return;
    for (const url of view.urls) URL.revokeObjectURL(url);
    view.urls.clear();
    view.paper.replaceChildren();
  }
  function stopImages() {
    epoch++;
    page.cancel();
    return pictures;
  }
  function images() {
    const view = state, stamp = ++epoch;
    const valid = () => live() && view === state && epoch === stamp;
    if (!view?.doc.sourceId || pending || busy) return;
    pictures = pictures.then(async () => {
      const local = new Map();
      for (const p of view.pictures) {
        if (!valid()) return;
        if (p.done) continue;
        const { asset, fig, fallback } = p;
        try {
          if (!local.has(asset.id)) {
            if (view.urls.size >= 30) break;
            const { blob } = await page.image({
              sourceId: view.doc.sourceId,
              assetId: asset.id,
              signal,
            });
            if (!valid()) return;
            if (blob.type !== "image/png" || blob.size > 4194304) continue;
            const url = URL.createObjectURL(blob);
            view.urls.add(url);
            local.set(asset.id, url);
          }
          const img = node("img");
          img.alt = asset.label;
          img.onerror = () => {
            img.remove();
            fallback.hidden = false;
          };
          img.onload = () => {
            if (valid()) progress();
          };
          img.src = local.get(asset.id);
          fallback.hidden = true;
          fig.prepend(img);
        } catch (e) {
          if (!valid()) return;
          if (e.code === "TRANSFER_EXPIRED") break;
        }
        p.done = true;
      }
    }).catch(report);
  }
  function swap(view, reverse = false) {
    if (!view || !live() || busy) return;
    stopImages();
    clearHit();
    toggleMenu(false);
    if (state) {
      state.scroll = scroll.scrollTop;
      state.redo = reverse && !view.redo;
    }
    if (view !== prior) release(prior);
    prior = state;
    state = view;
    revision++;
    ctx.changed();
    changed();
    scroll.replaceChildren(state.paper);
    query.value = state.query;
    findBox.hidden = true;
    refresh();
    scroll.scrollTop = state.scroll;
    restoreSelection();
    images();
  }
  async function load(scope) {
    if (busy || pending || sending) return;
    const before = ctx.revision();
    busy = true;
    refresh();
    try {
      await stopImages();
      if (!live() || !ctx.current(before)) return;
      const result = await page.request({ scope, signal });
      if (!live() || !ctx.current(before)) return;
      if (result.scope !== scope) throw { code: "SOURCE_CHANGED" };
      const view = article(readDocument(result.snapshot, scope, result), ctx);
      busy = false;
      swap(view);
      scroll.focus();
    } finally {
      busy = false;
      if (live()) {
        refresh();
        images();
      }
    }
  }
  async function locate(currentBlock) {
    if (busy || pending || !state?.doc.sourceId) return;
    const view = state;
    busy = true;
    refresh();
    try {
      await stopImages();
      if (!live() || state !== view) return;
      const top = scroll.getBoundingClientRect().top;
      const id = view.selectedId ?? view.doc.data.blocks.find((b) => {
        const el = view.positions.get(b.id);
        return b.kind !== "group" && el?.getBoundingClientRect().bottom > top;
      })?.id;
      const result = await page.locate({
        sourceId: view.doc.sourceId,
        blockId: currentBlock ? id : undefined,
        signal,
      });
      if (live() && currentBlock && !result.located) ctx.toast(t("Fallback"));
    } finally {
      busy = false;
      if (live()) refresh();
    }
  }
  root.addEventListener("mousedown", (e) => {
    if (state?.text && e.target.closest("button")) e.preventDefault();
    if (!wrap.contains(e.target)) toggleMenu(false);
  }, { signal });
  root.addEventListener("keydown", (e) => {
    if (!live() || !state || e.isComposing) return;
    if (e.key === "Escape") {
      if (!menu.hidden) {
        toggleMenu(false);
        send.focus();
      } else if (!findBox.hidden) toggleFind(false);
      else if (!tools.hidden && !busy) {
        closeTools();
        more.focus();
      } else return;
    } else if (!menu.hidden && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      const items = [...menu.querySelectorAll("button:enabled")];
      const i = items.indexOf(document.activeElement);
      items[
        e.key === "Home"
          ? 0
          : e.key === "End"
          ? items.length - 1
          : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
      ]?.focus();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") toggleFind(true);
    else if (
      (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && e.target !== query && prior &&
      !busy
    ) swap(prior, true);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, { signal });
  menu.addEventListener("focusout", (e) => {
    if (e.relatedTarget && !wrap.contains(e.relatedTarget)) toggleMenu(false);
  });
  function valid(slice, o) {
    return live() && !busy && !sending && o?.signal && !o.signal.aborted && o.mode === "replace" &&
      (o.slot ?? "input") === "input" && typeof o.transferId === "string" &&
      o.transferId.length > 0 &&
      !receipts.has(o.transferId) && o.targetRevision === revision &&
      o.selectionRevision === selectionRevision &&
      slice?.sourceTool === "page.outline" && slice.kind === "snapshot" &&
      slice.data?.scope === "selection";
  }
  function discard(ticket = pending) {
    if (!ticket || pending !== ticket) return;
    pending = null;
    ticket.signal.removeEventListener("abort", ticket.cancel);
    release(ticket.view);
    ticket.view = null;
    if (ticket.attaching) page.cancel();
    ticket.data = null;
  }
  const reject = { ok: false, code: "TARGET_CHANGED" };
  async function prepareInput(slice, o) {
    if (pending || !valid(slice, o)) return reject;
    // 准备时只有本次事务可使用关联。取消后，即使授权迟到也不再创建视图或请求图片。
    const ticket = pending = {
      signal: o.signal,
      id: o.transferId,
      data: JSON.stringify(slice.data),
      cancel: () => discard(ticket),
    };
    ticket.signal.addEventListener("abort", ticket.cancel, { once: true });
    try {
      await stopImages();
      if (ticket !== pending || !valid(slice, o)) {
        discard(ticket);
        return reject;
      }
      ticket.attaching = true;
      const info = await page.attach(slice.data);
      ticket.attaching = false;
      if (ticket !== pending || !valid(slice, o)) {
        discard(ticket);
        return reject;
      }
      if (
        !info || info.scope !== "chapter" || info.fullPage !== false || !info.sourceId ||
        !Number.isFinite(info.expiresAt) || info.expiresAt <= Date.now()
      ) {
        discard(ticket);
        return { ok: false, code: "SOURCE_CHANGED" };
      }
      ticket.expires = info.expiresAt;
      ticket.view = article(readDocument(slice.data, "chapter", info), ctx);
      return ticket;
    } catch (error) {
      discard(ticket);
      return { ok: false, code: error.code || "SOURCE_CHANGED" };
    }
  }
  function acceptInput(slice, o) {
    const ticket = pending;
    if (
      !ticket || ticket !== o?.prepared || !ticket.view || !valid(slice, o) ||
      ticket.id !== o.transferId ||
      ticket.signal !== o.signal || ticket.expires <= Date.now() ||
      ticket.data !== JSON.stringify(slice.data)
    ) {
      if (ticket === o?.prepared) discard(ticket);
      return reject;
    }
    // 同步提交后由视图负责释放本地副本；准备阶段的信号不再拥有正文。
    const view = ticket.view;
    ticket.view = null;
    discard(ticket);
    receipts.add(o.transferId);
    swap(view);
    return true;
  }
  function suspend() {
    if (state) state.scroll = scroll.scrollTop;
    active = false;
    discard();
    stopImages();
    clearHit();
    toggleMenu(false);
  }
  function resume() {
    if (disposed) return;
    active = true;
    refresh();
    if (state) {
      scroll.scrollTop = state.scroll;
      restoreSelection();
      images();
      if (!findBox.hidden && state.hit && globalThis.CSS?.highlights && globalThis.Highlight) {
        CSS.highlights.set("s16-find", new Highlight(state.hit.range));
      }
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    suspend();
    resize?.disconnect();
    page.dispose();
    release(state);
    release(prior);
    state = prior = null;
    receipts.clear();
  }
  signal.addEventListener("abort", dispose, { once: true });
  style();
  refresh();
  return {
    prepareInput,
    acceptInput,
    dispose,
    suspend,
    resume,
    download: () =>
      !!state && ctx.download(state.paper.innerText ?? state.paper.textContent, "reader.txt"),
    inspectInput: () => ({
      revision,
      selectionRevision,
      occupied: !!state,
      dirty: false,
      title: state?.doc.title?.slice(0, 100),
      modes: [],
    }),
  };
}
