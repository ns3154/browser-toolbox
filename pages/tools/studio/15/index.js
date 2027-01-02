// SPDX-License-Identifier: GPL-3.0-or-later
import { isFormulaRisk } from "../shared/data/index.js";
import { createPageSource } from "../shared/page/page_source.js";
import { button, node, segments, select } from "../shared/ui.js";
import { csv, filterLinks, markdown, navigate, readLinks } from "./links.js";

const target = "markdown.edit";
const pageSize = 100;
function initial(source = null) {
  return {
    source,
    selected: new Set(),
    include: false,
    dedupe: true,
    anchors: true,
    site: "all",
    domain: "",
    keyword: "",
    type: "",
    offset: 0,
  };
}
function checkbox(label, name, change) {
  const input = node("input", "s15-" + name);
  input.type = "checkbox";
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => change(input.checked));
  return input;
}

export function mount(ctx) {
  return workspace(ctx, createPageSource({ toolId: "link.extract", signal: ctx.signal }));
}

export function workspace(ctx, page) {
  const t = (key, values) => ctx.t("studio15" + key[0].toUpperCase() + key.slice(1), values);
  const formatter = new Intl.NumberFormat(document.documentElement.lang || undefined);
  const number = (n) => formatter.format(n);
  const action = (key, name, run, options = {}) => {
    const el = button(t(key), run, options);
    el.classList.add("s15-" + name);
    return el;
  };
  let state = initial(),
    previous,
    redo = false,
    result,
    lost = false,
    busy = false,
    pendingSelection = false,
    lastId,
    task = 0;
  const scope = segments(
    t("Scope"),
    [["page", t("Page")], ["selection", t("Selection")]],
    "page",
    (value) => {
      if (state.source) read(value);
      else ctx.status(value === "selection" ? t("SelectFirst") : t("Choose"));
    },
  );
  scope.element.classList.add("s15-scope");
  const readButton = action("Choose", "read", () => read(scope.value));
  const stop = action("Stop", "stop", cancel);
  const undo = action("Undo", "undo", swap);
  const origin = node("div", "s15-origin");
  ctx.localNote.textContent = t("Local");
  ctx.actions.append(undo, stop, readButton);
  ctx.origin.append(origin, scope.element);
  ctx.board.classList.add("s15-main");
  ctx.footer.classList.add("s15-footer");

  const site = segments(
    t("Boundary"),
    ["all", "internal", "external"].map((k) => [k, t(k)]),
    "all",
    (value) => filter("site", value),
  );
  site.element.classList.add("s15-site");
  site.element.title = t("Boundary");
  function chip(key, name) {
    const el = action(key, name, () => filter(name, !state[name]));
    el.className = "chip s15-" + name;
    return el;
  }
  const dedupe = chip("Dedupe", "dedupe"), anchors = chip("Anchors", "anchors");
  const search = node("input", "s15-search input-box");
  search.type = "search";
  search.placeholder = t("Search");
  search.setAttribute("aria-label", search.placeholder);
  search.addEventListener("input", () => filter("keyword", search.value));
  const type = select(t("Types"), [], "", (value) => filter("type", value));
  type.classList.add("s15-type");
  const domain = select(t("Domains"), [], "", (value) => filter("domain", value));
  domain.classList.add("s15-domain");
  domain.title = t("Boundary");
  ctx.toolbar.append(site.element, node("span", "v-div"), dedupe, anchors, type, domain, search);
  const summary = node("section", "s15-summary"), counts = node("span"), total = node("span");
  const include = checkbox(t("Include"), "include", (v) => filter("include", v));
  const extra = node("label");
  extra.append(include, t("Include"));
  summary.append(counts, extra, total);
  const card = node("section", "s15-card");
  const comparison = node("div", "pane-head white s15-compare");
  const scroll = node("div", "s15-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", t("Boundary"));
  const table = node("table", "data-table"), head = node("thead"), body = node("tbody");
  const all = checkbox(t("AllVisible"), "all", (checked) => toggle(result.visible, checked));
  table.append(head, body);
  const empty = node("p", "s15-empty");
  scroll.append(table, empty);
  const pager = node("div", "s15-pager");
  const prev = action("Prev", "prev", () => move(-pageSize), { small: true });
  const next = action("Next", "next", () => move(pageSize), { small: true });
  const position = node("span");
  pager.append(prev, position, next);
  const preview = node("section", "s15-preview"), caption = node("strong"), output = node("pre");
  preview.tabIndex = 0;
  const raw = checkbox(t("Raw"), "raw", () => ctx.changed("options"));
  const risk = node("label", "s15-risk");
  risk.append(raw, node("span"));
  preview.append(caption, output, risk);
  card.append(comparison, scroll, pager, preview);
  const coverage = node("div", "s15-notice");
  const notice = node("div", "s15-notice");
  notice.setAttribute("role", "alert");
  const warning = node("section", "s15-warning");
  const warnTitle = node("div", "pane-head white");
  warnTitle.append(
    node("strong", "pane-title", t("Protection")),
    node("span", "tag tag-warn", t("Lost")),
  );
  const box = node("div", "s15-box"), message = node("div"), recovery = node("div", "s15-actions");
  const reselect = action("Reselect", "reselect", () => read("selection", true), {
    primary: true,
    small: true,
  });
  const whole = action("Whole", "whole", () => read("page"), { small: true });
  const keep = action("Keep", "keep", () => {
    lost = false;
    notify();
    render();
    readButton.focus();
  }, { small: true });
  recovery.append(reselect, whole, keep);
  box.append(message, recovery);
  warning.append(warnTitle, box, node("p", "", t("Hint")));
  ctx.board.append(notice, coverage, summary, card, warning);
  const bar = node("div", "s15-actions");
  const buttons = new Map();
  for (
    const [name, key] of [["open", "Open"], ["urls", "Urls"], ["csv", "Csv"], ["send", "Send"], [
      "md",
      "Md",
    ]]
  ) {
    if (name === "send" && !ctx.canHandoff(target)) continue;
    const el = action(key, name, () => perform(name), { primary: name === "md" });
    buttons.set(name, { el, key });
    bar.append(el);
  }
  ctx.footer.append(bar);

  function move(delta) {
    if (busy) return;
    state.offset += delta;
    rows();
    scroll.focus();
  }
  function filter(key, value) {
    if (busy) return;
    state[key] = value;
    if (key !== "include") state.include = false;
    state.offset = 0;
    ctx.changed("options");
    render();
  }
  function toggle(items, on) {
    if (busy) return;
    for (const row of items) {
      if (on) {
        if (!result.checked.has(row.id)) state.selected.add(row.id);
      } else for (const id of row.ids) state.selected.delete(id);
    }
    ctx.changed("selection");
    update();
    for (const input of body.querySelectorAll("input")) {
      input.checked = result.checked.has(input.dataset.id);
    }
  }
  function rows() {
    const compare = state.source?.scope === "selection";
    const tr = node("tr");
    const first = node("th");
    first.append(all);
    tr.append(first);
    const cols = compare
      ? ["Title", "Href", "Resolved", "Class", "Times"]
      : ["Title", "Url", "Domain", "Times"];
    for (const col of cols) tr.append(node("th", "", t(col)));
    head.replaceChildren(tr);
    const fragment = document.createDocumentFragment();
    const end = Math.min(state.offset + pageSize, result.visible.length);
    for (const row of result.visible.slice(state.offset, end)) {
      const line = node("tr"), cell = node("td");
      const check = checkbox(row.title + " · " + row.url, "item", (v) => toggle([row], v));
      check.checked = result.checked.has(row.id);
      check.dataset.id = row.id;
      cell.append(check);
      const title = node("td", "s15-title", row.title);
      title.title = t("Location", { position: number(row.position) }) + "\n" + row.href;
      line.append(cell, title);
      if (compare) line.append(node("td", "mono s15-href", row.href));
      line.append(
        node("td", "mono s15-url", row.url),
        node("td", compare ? "" : "mono", compare ? t(row.site) : row.domain),
      );
      const times = node("td");
      times.append(node("span", "tag", t("Count", { count: number(row.count) })));
      line.append(times);
      fragment.append(line);
    }
    body.replaceChildren(fragment);
    scroll.scrollTop = 0;
    pager.hidden = result.visible.length <= pageSize;
    prev.disabled = state.offset === 0;
    next.disabled = end >= result.visible.length;
    position.textContent = number(state.offset + 1) + "–" + number(end) + " / " +
      number(result.visible.length);
    empty.hidden = !!result.visible.length;
    empty.textContent = state.source ? t("Empty") : t("SelectFirst");
    table.hidden = !state.source;
  }

  function update() {
    const source = state.source;
    result = filterLinks(source || { unique: [], rows: [] }, state);
    const { visible, checked, hidden, output: items } = result;
    if (!hidden) state.include = false;
    const count = number(items.length);
    extra.hidden = !hidden;
    include.checked = state.include;
    all.checked = !!visible.length && visible.length === checked.size;
    all.disabled = !visible.length;
    all.indeterminate = !!checked.size && !all.checked;
    const summaryText = t("Summary", {
      visible: number(visible.length),
      site: t(state.site),
      selected: number(checked.size),
      hidden: number(hidden),
    });
    counts.replaceChildren(
      ...summaryText.split(/(\p{N}+(?:[.,\u00a0\u202f]\p{N}+)*)/u).map((part, i) =>
        i % 2 ? node("strong", "", part) : part
      ),
    );
    total.textContent = source
      ? t("Total", { count: number(source.rows.length), unique: number(source.unique.length) })
      : "";
    const label = t(state.include ? "Included" : "Range", {
      count,
      site: t(state.include ? "all" : state.site),
    });
    ctx.status(lost ? t("Waiting") : source ? label : t("Choose"), { warning: lost });
    for (const [name, { el, key }] of buttons) {
      el.textContent = t(key, { count });
      el.title = label;
      el.disabled = busy || lost || !items.length || (name === "send" && !ctx.canHandoff(target));
    }
    preview.hidden = lost || !items.length;
    caption.textContent = t("Preview", { count, site: t(state.include ? "all" : state.site) });
    output.textContent = markdown(items.slice(0, 50)) +
      (items.length > 50 ? "\n" + t("First", { count: number(50) }) : "");
    raw.checked = false;
    const risks = csvRisk(items);
    risk.hidden = !risks;
    risk.lastChild.textContent = t("Risk", { count: number(risks) }) + " " + t("Raw");
  }
  function headers() {
    return [t("Title"), t("Url")];
  }
  function csvRisk(items) {
    return headers().filter(isFormulaRisk).length +
      items.reduce((n, r) => n + Number(isFormulaRisk(r.title)) + Number(isFormulaRisk(r.url)), 0);
  }
  function render() {
    const src = state.source;
    const compare = src?.scope === "selection";
    coverage.textContent = src
      ? [
        !src.complete ? t("Partial", { count: number(src.scanned) }) : "",
        src.excluded ? t("Excluded", { count: number(src.excluded) }) : "",
      ].filter(Boolean).join(" · ")
      : "";
    coverage.hidden = !coverage.textContent;
    scope.set(lost || pendingSelection ? "selection" : src?.scope || scope.value);
    scope.buttons.get("page").textContent = src?.scope === "page" && !lost && !pendingSelection
      ? t("PageCount", { count: number(src.rows.length), unique: number(src.unique.length) })
      : t("Page");
    readButton.textContent = t(src ? "Again" : "Choose");
    ctx.root.classList.toggle("s15-lost", lost);
    bar.hidden = lost;
    card.hidden = lost && !src;
    ctx.localNote.textContent = t(lost ? "NoSelection" : "Local");
    undo.hidden = !previous;
    undo.textContent = t(redo ? "Redo" : "Undo");
    origin.replaceChildren();
    if (src) {
      origin.append(t("From"), node("strong", "", src.title), node("span", "mono", src.url));
      if (pendingSelection && !compare) origin.append(node("span", "tag", t("Page")));
    } else origin.textContent = t("SelectFirst");
    site.set(state.site);
    for (
      const [el, key, label] of [[dedupe, "dedupe", "Dedupe"], [anchors, "anchors", "Anchors"]]
    ) {
      el.classList.toggle("active", state[key]);
      el.setAttribute("aria-pressed", String(state[key]));
      el.textContent = (state[key] ? "✓ " : "") + t(label);
    }
    type.value = state.type;
    domain.value = state.domain;
    if (search.value !== state.keyword) search.value = state.keyword;
    ctx.toolbar.hidden = !src || lost;
    summary.hidden = !src || lost;
    comparison.hidden = !compare;
    if (compare) {
      comparison.replaceChildren(
        node("strong", "pane-title", t("Compare")),
        node("span", "tag tag-info", t("Base", { url: src.base })),
      );
    }
    warning.hidden = !lost;
    const count = number(src?.rows.length || 0);
    message.textContent = t(src ? "Retained" : "NoSelection", { count });
    keep.textContent = t(src ? "Keep" : "Dismiss", { count });
    reselect.textContent = t(lastId ? "Reselect" : "PickAgain");
    update();
    for (const [key, el] of site.buttons) {
      el.textContent = t(key) + " " + number(result.counts[key]);
    }
    rows();
    lock();
  }
  function lock() {
    readButton.disabled = undo.disabled = busy;
    stop.hidden = !busy;
    for (const el of scope.buttons.values()) el.disabled = busy;
    for (const el of [ctx.toolbar, card, warning]) el.inert = busy;
    for (
      const el of [
        domain,
        type,
        search,
        include,
        raw,
        dedupe,
        anchors,
        ...site.buttons.values(),
        ...body.querySelectorAll("input"),
      ]
    ) el.disabled = busy;
    all.disabled = busy || !result.visible.length;
    for (const [name, { el }] of buttons) {
      el.disabled = busy || lost || !result.output.length ||
        (name === "send" && !ctx.canHandoff(target));
    }
  }
  function reset() {
    fill(domain, "Domains", state.source.rows.map((r) => r.domain));
    fill(type, "Types", state.source.rows.map((r) => r.extension));
    function fill(type, label, values) {
      const types = new Set(values.filter(Boolean));
      type.replaceChildren(node("option", "", t(label)));
      type.firstChild.value = "";
      for (const key of [...types].sort()) {
        const item = node("option", "", key);
        item.value = key;
        type.append(item);
      }
    }
    ctx.changed();
    ctx.changed("selection");
    notify();
    lost = false;
    pendingSelection = false;
  }
  function swap() {
    if (!previous || busy) return;
    [previous, state] = [state, previous];
    lastId = undefined;
    redo = !redo;
    reset();
    render();
  }
  function notify(text = "") {
    notice.textContent = text;
    notice.hidden = !text;
  }
  function cancel() {
    task++;
    busy = false;
    page.cancel();
    lock();
    if (ctx.isCurrent()) {
      scope.set(pendingSelection ? "selection" : state.source?.scope || scope.value);
      notify(t("Stopped"));
      readButton.focus();
    }
  }
  async function read(requested, focusOnly = false) {
    if (busy || !ctx.isCurrent()) return;
    const id = ++task, before = ctx.revision();
    const current = () => id === task && ctx.current(before);
    busy = true;
    lock();
    notify(t("Working"));
    let candidate;
    try {
      const remembered = focusOnly && lastId;
      candidate = remembered || (await page.pick()).sourceId;
      if (!current()) return;
      if (focusOnly) {
        lastId = undefined;
        try {
          await page.reselect({ sourceId: candidate });
        } catch (e) {
          // 过期后只能让用户重新指定同窗来源，绝不按相同标题或地址自动匹配。
          if (
            !remembered || !current() ||
            !["TRANSFER_EXPIRED", "SOURCE_CHANGED", "RESTRICTED_PAGE", "TOOLS_DISABLED"].includes(
              e.code,
            )
          ) throw e;
          notify(page.message(e));
          const fresh = await page.pick();
          if (!current()) return;
          await page.reselect({ sourceId: fresh.sourceId });
        }
        if (!current()) return;
        lastId = undefined;
        lost = false;
        pendingSelection = true;
        scope.set("selection");
        notify(t("SelectFirst"));
        return;
      }
      const data = await page.request({ sourceId: candidate, scope: requested });
      if (!current()) return;
      const source = readLinks(data, requested, t("Untitled"));
      previous = state.source ? state : null;
      state = initial(source);
      lastId = requested === "selection" ? candidate : undefined;
      redo = false;
      reset();
    } catch (e) {
      if (!current()) return;
      if (focusOnly && e.code !== "CANCELLED") lastId = undefined;
      if (
        requested === "selection" &&
        ["SELECTION_LOST", "SOURCE_CHANGED", "TRANSFER_EXPIRED"].includes(e.code)
      ) {
        lost = true;
        pendingSelection = true;
        if (!focusOnly) lastId = e.code === "SELECTION_LOST" ? candidate : undefined;
      }
      notify(e.code === "SELECTION_LOST" && lost ? "" : page.message(e));
    } finally {
      if (id === task) {
        busy = false;
        render();
        if (ctx.isCurrent()) (lost ? reselect : readButton).focus({ preventScroll: true });
      }
    }
  }

  async function perform(name) {
    const items = result.output;
    if (busy || lost || !items.length || !ctx.isCurrent()) return;
    const id = ++task, before = ctx.revision(), count = number(items.length);
    const valid = () => task === id && ctx.current(before);
    busy = true;
    lock();
    notify();
    try {
      if (name === "open") {
        const approved = await ctx.guard({
          title: t("Open", { count }),
          message: t("Confirm", { count }),
          preview: items.map((r) => r.domain + "  ·  " + r.url).join("\n"),
          confirm: t("Open", { count }),
        });
        if (!approved || !valid()) return;
        const opened = await navigate(items, valid, (opts) => chrome.tabs.create(opts));
        if (valid()) notify(t("Opened", { opened: number(opened), count }));
      } else if (name === "csv") {
        const protect = !raw.checked;
        const file = csv(items, headers(), protect);
        if (
          !protect && file.riskCount &&
          !await ctx.guard({
            title: t("Raw"),
            message: t("Unsafe", { count: number(file.riskCount) }),
            confirm: t("Raw"),
          })
        ) return;
        if (valid() && !ctx.download(file.text, "links.csv", "text/csv;charset=utf-8")) {
          notify(t("Error"));
        }
      } else if (name === "send") {
        if (ctx.canHandoff(target)) {
          await ctx.handoff(target, {
            kind: "markdown",
            text: markdown(items),
            count: items.length,
            unit: "items",
          });
        }
      } else {
        const text = name === "md" ? markdown(items) : items.map((r) => r.url).join("\n");
        if (!await ctx.copy(text) && valid()) {
          caption.textContent = t(name === "md" ? "Md" : "Urls", { count });
          output.textContent = text;
          const range = document.createRange();
          range.selectNodeContents(output);
          document.getSelection()?.removeAllRanges();
          document.getSelection()?.addRange(range);
          notify(t("CopyFailed"));
        }
      }
    } catch (e) {
      if (valid()) notify(e.code === "LIMIT_EXCEEDED" ? page.message(e) : t("Error"));
    } finally {
      if (id === task) {
        busy = false;
        lock();
        if (ctx.isCurrent()) buttons.get(name).el.focus({ preventScroll: true });
      }
    }
  }

  render();
  return {
    get busy() {
      return busy;
    },
    suspend() {
      if (busy) {
        task++;
        busy = false;
        page.cancel();
        notify();
        lock();
      }
    },
    resume() {
      lock();
    },
    dispose() {
      task++;
      page.dispose();
      state = initial();
      previous = result = lastId = undefined;
    },
  };
}
