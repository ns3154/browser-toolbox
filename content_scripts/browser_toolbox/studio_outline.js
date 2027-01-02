// SPDX-License-Identifier: GPL-3.0-or-later
(function () {
  if (globalThis.BrowserToolboxStudioOutline) return;
  const headings = "h1,h2,h3,h4,h5,h6,[role=heading][aria-level]";
  const source = () => globalThis.BrowserToolboxPageSourceRead;
  const level = (el) =>
    /^H[1-6]$/.test(el.tagName)
      ? +el.tagName[1]
      : el.getAttribute("role") === "heading" && /^[1-6]$/.test(el.getAttribute("aria-level"))
      ? +el.getAttribute("aria-level")
      : 0;

  // 一次遍历生成层级与锚点索引。隐藏的同名节点也参与判重。
  function scan() {
    const items = [], stack = [], anchors = new Map(), begin = performance.now();
    const walker = document.createTreeWalker(document, 1);
    let limited = false, nodes = 0, chars = 0;
    for (let el = walker.nextNode(); el; el = walker.nextNode()) {
      if (++nodes > 50000 || performance.now() - begin > 5000) {
        limited = true;
        break;
      }
      for (const key of new Set([el.id, el.tagName === "A" && el.getAttribute("name")])) {
        if (key && key.length <= 256) anchors.set(key, anchors.has(key) ? null : el);
      }
      const rank = level(el);
      if (!rank || !source().visible(el)) continue;
      const text = document.createTreeWalker(el, 5);
      let name = "";
      for (let child = text.nextNode(); child; child = text.nextNode()) {
        if (++nodes > 50000 || name.length > 8192 || performance.now() - begin > 5000) {
          limited = true;
          break;
        }
        if (child.nodeType === 3 && source().visible(child.parentElement)) name += child.data;
        else if (child.tagName === "IMG" && source().visible(child)) name += child.alt;
        else if (child.tagName === "BR") name += " ";
      }
      if (limited || name.length > 8192 || (chars += name.length) > 524288) {
        limited = true;
        break;
      }
      name = name.replace(/\s+/gu, " ").trim();
      if (!name) continue;
      if (items.length >= 3000) {
        limited = true;
        break;
      }
      while (stack.at(-1)?.rank >= rank) stack.pop();
      const parent = stack.at(-1);
      if (parent) parent.branch = true;
      const item = { el, container: el.parentElement, name, rank, parent, depth: stack.length };
      stack.push(item);
      items.push(item);
    }
    if (!limited) {
      for (const item of items) {
        if (performance.now() - begin > 5000) {
          limited = true;
          break;
        }
        item.url = source().anchorUrl(item.el, anchors);
      }
    }
    if (limited) { for (const item of items) item.url = undefined; }
    return { items, limited };
  }
  function same(a, b) {
    return a.limited === b.limited && a.items.length === b.items.length && a.items.every((x, i) => {
      const y = b.items[i];
      return x.el === y.el && x.container === y.container && x.name === y.name &&
        x.rank === y.rank && x.url === y.url;
    });
  }
  function search(items, q) {
    const expand = new Set(), hits = [];
    if (q) {
      for (const item of items) {
        if (!item.name.toLowerCase().includes(q.toLowerCase())) continue;
        hits.push(item);
        for (let p = item.parent; p; p = p.parent) expand.add(p);
      }
    }
    return { expand, hits };
  }
  function header() {
    let bottom = 0;
    for (const el of document.elementsFromPoint?.(Math.max(1, (innerWidth - 336) / 2), 2) ?? []) {
      if (["fixed", "sticky"].includes(getComputedStyle(el).position)) {
        const b = el.getBoundingClientRect().bottom;
        if (b > 0 && b < innerHeight / 2) bottom = Math.max(bottom, b);
      }
    }
    return bottom;
  }
  // 保留可见锚点相对各层滚动容器的偏移。节点失效时只恢复仍可用的坐标。
  function position() {
    const y = scrollY, x = scrollX, top = header() + 10;
    const el = document.elementsFromPoint?.(Math.max(1, (innerWidth - 336) / 2), top)
      ?.find((n) =>
        n !== document.body && source().visible(n) &&
        !["fixed", "sticky"].includes(getComputedStyle(n).position)
      );
    const ref = el && new WeakRef(el), offset = el?.getBoundingClientRect().top, parents = [];
    for (let p = el?.parentElement; p && p !== document.scrollingElement; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight || p.scrollWidth > p.clientWidth) {
        parents.push({
          ref: new WeakRef(p),
          top: p.scrollTop,
          left: p.scrollLeft,
          dy: offset - p.getBoundingClientRect().top,
        });
      }
    }
    return () => {
      const target = ref?.deref();
      let ok = !!target && source().visible(target);
      let exact = true;
      for (const saved of parents) {
        const p = saved.ref.deref();
        if (!p?.isConnected) {
          ok = false;
          continue;
        }
        ok &&= p.contains(target);
        const expected = ok
          ? p.scrollTop + target.getBoundingClientRect().top - p.getBoundingClientRect().top -
            saved.dy
          : saved.top;
        p.scrollTo({ left: saved.left, top: expected, behavior: "instant" });
        exact &&= Math.abs(p.scrollLeft - saved.left) < 2 && Math.abs(p.scrollTop - expected) < 2;
      }
      const targetY = ok ? scrollY + target.getBoundingClientRect().top - offset : y;
      document.defaultView.scrollTo({ left: x, top: targetY, behavior: "instant" });
      return exact && (!ref || ok) && Math.abs(scrollY - targetY) < 2 && Math.abs(scrollX - x) < 2;
    };
  }

  const css = `
  :host{--bg:#f4f7f5;--paper:#fff;--line:#cfdcd4;--edge:#b6c8bd;--ink:#182920;--muted:#3f5549;--accent:#15803d;--strong:#14532d;--soft:#dfece4;--blue:#1d445d;--pale:#edf4f8}
  :host([data-dark]){--bg:#1e2923;--paper:#15201b;--line:#42574a;--edge:#597661;--ink:#edf7f0;--muted:#c3d6ca;--accent:#6ad695;--strong:#acf3c3;--soft:#224532;--blue:#b4ddfc;--pale:#203b50;color-scheme:dark}
  *{box-sizing:border-box} [hidden]{display:none!important}
  aside{font:12.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:var(--paper);color:var(--ink);height:100%;display:flex;flex-direction:column;border-left:1px solid var(--edge);overflow:auto;overscroll-behavior:contain}
  button,input{font:inherit;color:inherit;background:transparent;border:0;padding:0;min-width:0}
  button{cursor:pointer;overflow-wrap:anywhere;border-radius:5px}
  button:disabled{opacity:.55;cursor:default}button:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
  button:enabled:hover{background:var(--soft);color:var(--strong)}
  header,footer{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:8px 12px;min-height:46px;background:var(--bg);border-bottom:1px solid var(--line)}
  strong{margin-right:auto;font-size:13px}
  header button,footer button,.show,.empty button{font-size:11.5px;font-weight:600;background:var(--paper);border:1px solid var(--edge);padding:2px 8px;min-height:24px}
  header .refresh{background:transparent;border-color:transparent;color:var(--muted)}
  .search{padding:10px 12px;border-bottom:1px solid var(--line);font-size:11px;color:var(--muted)}
  .box{display:flex;align-items:center;gap:5px;border:1px solid var(--edge);border-radius:6px;padding:0 10px;height:30px;margin-bottom:6px}
  .box:focus-within{border-color:var(--accent);box-shadow:0 0 0 .5px var(--accent)}
  input{outline:none;flex:1;font-size:12.5px;color:var(--ink)}
  nav{flex:1;min-height:68px;overflow:auto;overscroll-behavior:contain;padding:10px 8px}
  .row{align-items:center;display:flex;gap:4px;padding:5px 10px;margin-bottom:3px;border-radius:5px;color:var(--muted);min-height:33px;overflow-wrap:anywhere}
  .jump{flex:1;text-align:left;line-height:1.55;padding:2px 0}
  .toggle{font-size:11px;min-width:14px}.link,.badge{font:11px/1.5 ui-monospace,monospace;max-width:36%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .hit{color:var(--blue);background:var(--pale);font-weight:700}
  .hit:not([data-match-active]){background:transparent}.current{color:var(--strong);background:var(--soft);box-shadow:inset 3px 0 var(--accent);font-weight:700}
  .hit .link,.badge{font:600 10.5px/1.5 system-ui;border:1px solid var(--edge);border-radius:4px;padding:0 6px}
  mark{background:#fde047;color:#182920;padding:0 2px}
  .note,.empty{margin:8px 12px;padding:9px 11px;background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--muted);font-size:11.5px;line-height:1.55;overflow-wrap:anywhere;max-height:24vh;overflow:auto}
  .note:empty{display:none}.empty{max-height:none}.empty p{margin:0 0 10px}
  footer{border:0;border-top:1px solid var(--line);flex-direction:column;gap:6px;padding:10px 12px;align-items:stretch;flex-shrink:0}
  .read,.empty .refresh{background:#146e40;color:white;border-color:#146e40;text-overflow:ellipsis;overflow:hidden;white-space:nowrap}
  .show{color:var(--strong);background:var(--paper);font:600 13px/1.6 system-ui;padding:6px}
  @media(max-width:840px){aside{box-shadow:-5px 0 14px #0002}header{padding:6px 8px}header button{padding:2px 5px}}
  `;
  function label(messages, key, name = "") {
    return messages["studio17" + key].replace("{name}", () => String(name));
  }
  function open({ onRead, onClose, signal, theme, messages, returnFocus }) {
    if (signal.aborted) return;
    if (document.defaultView.top !== document.defaultView.self) {
      onClose();
      return;
    }
    const t = (key, name) => label(messages, key, name);
    const host = document.createElement("div"), root = host.attachShadow({ mode: "closed" });
    host.dataset.studioOutline = "";
    host.lang = messages.languageTag;
    host.style.cssText =
      "all:initial!important;position:fixed!important;top:0!important;right:0!important;display:block!important;width:min(336px,100vw)!important;height:100dvh!important;z-index:2147483647!important;direction:ltr!important";
    const life = new AbortController(), opts = { signal: life.signal };
    const before = returnFocus === undefined ? document.activeElement : returnFocus,
      body = document.body,
      url = location.href;
    const stack = [], ids = new WeakMap(), folded = new WeakSet(), rows = new Map();
    let lastScroller;
    let seq = 0,
      model = { items: [] },
      current,
      selected,
      query = "",
      hits = [],
      expand = new Set(),
      cursor = 0;
    let stale = false,
      closed = false,
      reading = false,
      frame,
      delay,
      handler,
      restoreWidth,
      observer,
      visibility;
    const el = (tag, cls = "", text = "") => {
      const node = document.createElement(tag);
      node.className = cls;
      node.textContent = text;
      return node;
    };
    function safe(fn) {
      try {
        fn();
      } catch {
        close();
      }
    }
    function button(key, action, text = t(key)) {
      const btn = el("button", key.toLowerCase(), text);
      btn.type = "button";
      btn.dataset.action = key;
      btn.addEventListener("click", (e) => {
        if (e.isTrusted && ready()) safe(action);
      });
      return btn;
    }
    function ready() {
      if (closed || signal.aborted || document.hidden) return false;
      if (!host.isConnected || location.href !== url || body !== document.body) {
        close();
        return false;
      }
      return true;
    }
    const aside = el("aside"),
      nav = el("nav"),
      head = el("header"),
      foot = el("footer"),
      searchBox = el("div", "search"),
      box = el("div", "box"),
      input = el("input"),
      count = el("span"),
      note = el("div", "note"),
      warning = el("div", "note");
    const back = button("Back", () => {
      const restore = stack.pop();
      if (restore) note.textContent = restore() ? "" : t("Fallback");
      back.disabled = !stack.length;
      track();
    });
    const refresh = () =>
      button("Refresh", () => {
        rebuild();
        input.focus({ preventScroll: true });
      });
    const exit = () => button("Close", () => close(), "× " + t("Close"));
    const hide = button("Hide", () => toggle(true), "−"),
      show = button("Title", () => toggle(false));
    show.className = "show";
    hide.setAttribute("aria-label", t("Hide"));
    const read = button("Continue", send),
      copy = button("Copy", () => {
        if (verify()) write(model.items.map((i) => "  ".repeat(i.depth) + i.name).join("\n"));
      });
    read.className = "read";
    read.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
    const clear = button("Clear", () => {
      input.value = "";
      find();
      input.focus();
    }, "×");
    clear.setAttribute("aria-label", t("Clear"));
    input.placeholder = t("Search");
    input.maxLength = 256;
    input.setAttribute("aria-label", t("Search"));
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("autocorrect", "off");
    for (const n of [count, note, warning]) n.setAttribute("role", "status");
    aside.setAttribute("aria-label", t("Title"));
    nav.setAttribute("aria-label", t("Title"));
    box.append(input, count, clear);
    searchBox.append(box, el("div", "", t("Hint")));
    head.append(el("strong", "", t("Title")), refresh(), back, hide, exit());
    foot.append(read, copy);
    aside.append(head, searchBox, warning, nav, note, foot);
    if (root.adoptedStyleSheets && globalThis.CSSStyleSheet) {
      const style = new CSSStyleSheet();
      style.replaceSync(css);
      root.adoptedStyleSheets = [style];
    } else root.append(el("style", "", css));
    root.append(aside, show);
    show.hidden = true;
    const media = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    function paint() {
      host.toggleAttribute("data-dark", theme === "dark" || theme === "auto" && !!media?.matches);
    }
    function toggle(minimized) {
      aside.hidden = minimized;
      show.hidden = !minimized;
      host.style.setProperty("height", minimized ? "auto" : "100dvh", "important");
      host.style.setProperty("width", minimized ? "auto" : "min(336px,100vw)", "important");
      (minimized ? show : input).focus({ preventScroll: true });
    }
    function layout() {
      const narrow = innerWidth <= 840;
      hide.hidden = !narrow;
      if (!narrow && aside.hidden) toggle(false);
      if (narrow && restoreWidth) {
        restoreWidth();
        restoreWidth = null;
      }
      if (narrow || restoreWidth || !body || !body.isConnected) return;
      const style = getComputedStyle(body), rect = body.getBoundingClientRect();
      if (
        rect.right <= innerWidth - 336 || style.position !== "static" ||
        style.direction !== "ltr" ||
        !["block", "flow-root"].includes(style.display) || body.style.marginRight ||
        Math.abs(rect.left + rect.right - innerWidth) > 30 || Math.abs(rect.width - innerWidth) > 40
      ) return;
      const restore = position(), value = 336 + (parseFloat(style.marginRight) || 0) + "px";
      // 独立构造样式表，不触碰站点原有 style 属性、优先级或同期修改。
      if (!document.adoptedStyleSheets || !globalThis.CSSStyleSheet) return;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync("html > body { margin-right: " + value + "; }");
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      restoreWidth = () => {
        if (!document.adoptedStyleSheets.includes(sheet)) return;
        let at;
        try {
          at = position();
        } finally {
          document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) =>
            other !== sheet
          );
        }
        at?.();
      };
      if (
        body.getBoundingClientRect().right > innerWidth - 330 ||
        body.scrollWidth > body.clientWidth + 10
      ) {
        restoreWidth();
        restoreWidth = null;
      }
      restore();
    }
    function close(notify = true) {
      if (closed) return;
      closed = true;
      life.abort();
      observer?.disconnect();
      visibility?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(delay);
      if (handler) globalThis.handlerStack?.remove(handler);
      // 手动关闭先通知 P，避免移除宿主后 body 被误认为仍在等待恢复的确认框。
      try {
        if (notify) onClose();
      } finally {
        const focus = document.activeElement === host && !!root.activeElement;
        host.remove();
        try {
          restoreWidth?.();
        } finally {
          if (
            focus && location.href === url && before?.ownerDocument === document &&
            before.isConnected && document.contains(before) &&
            document.activeElement === document.body
          ) {
            before.focus?.({ preventScroll: true });
          }
        }
      }
    }
    function write(text) {
      const report = (k) => {
        if (!closed) note.textContent = t(k);
      };
      try {
        navigator.clipboard.writeText(text).then(() => report("Copied"), () => report("Failed"));
      } catch {
        report("Failed");
      }
    }
    function markStale() {
      stale = true;
      warning.textContent = t("Changed");
      read.disabled = copy.disabled = true;
    }
    function verify() {
      if (!ready() || stale || reading) return false;
      if (!same(model, scan())) {
        markStale();
        return false;
      }
      return true;
    }
    function send() {
      if (!verify() || model.limited) return;
      track();
      const item = selected || current;
      if (!item) return;
      if (
        !model.items.includes(item) || !source().visible(item.el) || level(item.el) !== item.rank ||
        (!model.limited && source().anchorUrl(item.el) !== item.url)
      ) {
        markStale();
        return;
      }
      // 交出原始节点后由 P3 同步截取；等待 P 在保留或撤销时统一终止侧栏。
      reading = true;
      read.disabled = true;
      note.textContent = t("Waiting");
      onRead({ element: item.el });
    }
    function jump(item) {
      if (!verify()) return;
      stack.push(position());
      if (stack.length > 100) stack.shift();
      back.disabled = false;
      selected = item;
      item.el.scrollIntoView({ behavior: "instant", block: "start" });
      const top = header();
      if (item.el.getBoundingClientRect().top < top) {
        document.defaultView.scrollBy({
          top: item.el.getBoundingClientRect().top - top,
          behavior: "instant",
        });
      }
      const missing = model.items.find((i) => !i.url);
      note.textContent = item.url
        ? (missing ? t("Local", missing.name) : "")
        : t("Local", item.name);
      track();
      decorate();
      if (innerWidth <= 840) toggle(true);
    }
    function track() {
      if (closed) return;
      let line = header() + 24;
      // 嵌套滚动区的阅读起点不一定在视口顶部。
      const panel = lastScroller?.deref();
      if (panel?.isConnected) {
        const rect = panel.getBoundingClientRect();
        if (rect.top < innerHeight && rect.bottom > line) line = Math.max(line, rect.top + 24);
      }
      let past, next, best = -Infinity, nearest = Infinity;
      for (const item of model.items) {
        if (!item.el.isConnected) continue;
        const top = item.el.getBoundingClientRect().top;
        if (top <= line && top >= best) {
          past = item;
          best = top;
        }
        if (top > line && top < nearest) {
          next = item;
          nearest = top;
        }
      }
      const found = past || next;
      if (current !== found) {
        current = found;
        decorate();
      }
    }
    function schedule() {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          safe(track);
        });
      }
    }
    function decorate() {
      for (const [item, row] of rows) {
        const active = current === item, chosen = selected === item;
        if (row.active === active && row.chosen === chosen) continue;
        row.active = active;
        row.chosen = chosen;
        row.node.classList.toggle("current", active);
        row.jump.setAttribute("aria-current", active ? "location" : "false");
        row.jump.setAttribute("aria-pressed", String(chosen));
        row.badge.hidden = !active;
        row.badge.textContent = active ? t("Current") : "";
        row.link.hidden = false;
        if (item.url) {
          row.link.textContent = active && !row.hit
            ? t("Current")
            : row.hit
            ? t("CopyLink")
            : decodeURIComponent(new URL(item.url).hash);
          row.link.classList.toggle("badge", active && !row.hit);
          row.badge.hidden = !active || !row.hit;
        }
        row.jump.title = item.name + (chosen ? " · " + t("Selected") : "");
      }
      read.textContent = selected ? t("Read", selected.name) : t("Continue");
      read.title = read.textContent;
      read.disabled = stale || reading || model.limited || !(selected || current);
    }
    function render() {
      const focus = root.activeElement;
      const saved = focus?.closest(".row")?.id, action = focus?.dataset.action;
      rows.clear();
      const fragment = document.createDocumentFragment(), matches = new Set(hits);
      for (const item of model.items) {
        const parent = rows.get(item.parent);
        if (item.parent && (!parent || parent.collapsed)) continue;
        const collapsed = folded.has(item.el) && !expand.has(item);
        const node = el("div", "row"), hit = matches.has(item);
        node.id = ids.get(item.el);
        node.style.paddingLeft = (10 + item.depth * 16) + "px";
        if (item.branch) {
          const toggle = button("Toggle", () => {
            if (collapsed) folded.delete(item.el);
            else {
              folded.add(item.el);
              expand.delete(item);
            }
            render();
          }, collapsed ? "▸" : "▾");
          toggle.setAttribute("aria-label", t("Toggle", item.name));
          toggle.setAttribute("aria-expanded", String(!collapsed));
          node.append(toggle);
        }
        const go = button("Jump", () => jump(item), item.name);
        const badge = el("span", "badge");
        if (hit) {
          node.classList.add("hit");
          const i = item.name.toLowerCase().indexOf(query.toLowerCase());
          go.replaceChildren(
            item.name.slice(0, i),
            el("mark", "", item.name.slice(i, i + query.length)),
            item.name.slice(i + query.length) + "（" + t("Hit") + "）",
          );
        }
        let link;
        if (item.url) {
          const text = decodeURIComponent(new URL(item.url).hash);
          link = button("Link", () => {
            if (!verify()) return;
            const fresh = source().anchorUrl(item.el);
            if (fresh && fresh === item.url) write(fresh);
            else markStale();
          }, hit ? t("CopyLink") : text);
          link.title = t("CopyLink") + " " + text;
          link.setAttribute("aria-label", link.title);
        } else link = el("span", "", t("NoAnchor"));
        link.className = "link";
        node.append(go, link, badge);
        fragment.append(node);
        rows.set(item, { node, jump: go, link, badge, hit, collapsed });
      }
      if (!model.items.length && !model.limited) {
        const empty = el("div", "empty");
        empty.append(el("p", "", t("Empty")), exit(), refresh());
        fragment.append(empty);
      }
      nav.replaceChildren(fragment);
      decorate();
      if (saved) {
        root.getElementById(saved)?.querySelector('[data-action="' + action + '"]')?.focus({
          preventScroll: true,
        });
      }
    }
    function reveal() {
      count.textContent = query
        ? (hits.length ? cursor + 1 : 0) + " / " + hits.length + " " + t("Matches")
        : "";
      clear.hidden = !input.value;
      for (const [i, item] of hits.entries()) {
        rows.get(item)?.node.toggleAttribute("data-match-active", i === cursor);
      }
      const row = rows.get(hits[cursor]);
      if (row) row.node.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
    function find() {
      query = input.value.trim();
      cursor = 0;
      ({ expand, hits } = search(model.items, query));
      render();
      reveal();
    }
    function rebuild() {
      if (reading) return;
      const old = selected;
      model = scan();
      stale = false;
      selected = model.items.find((i) =>
        i.el === old?.el && i.name === old.name && i.rank === old.rank &&
        i.container === old.container
      );
      visibility?.disconnect();
      for (const item of model.items) {
        if (!ids.has(item.el)) ids.set(item.el, "s17-" + (++seq));
        visibility?.observe(item.el);
      }
      current = null;
      back.disabled = !stack.length;
      copy.disabled = !model.items.length;
      const missing = model.items.find((i) => !i.url);
      note.textContent = missing && !model.limited ? t("Local", missing.name) : "";
      warning.textContent = model.limited ? t("Limit", model.items.length) : "";
      track();
      find();
    }
    function keyboard(e) {
      if (!e.isTrusted || e.isComposing || !ready()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        send();
        return;
      }
      if (e.target !== input) return;
      if (!hits.length) return;
      if (e.key === "Enter") {
        e.preventDefault();
        jump(hits[cursor]);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        cursor = (cursor + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length;
        reveal();
      }
    }
    try {
      signal.addEventListener("abort", () => close(false), { once: true, ...opts });
      document.defaultView.addEventListener("pagehide", () => close(), opts);
      for (const event of ["hashchange", "popstate"]) {
        document.defaultView.addEventListener(event, () => {
          if (location.href !== url) close();
        }, opts);
      }
      document.defaultView.addEventListener("resize", () =>
        safe(() => {
          layout();
          schedule();
        }), opts);
      document.defaultView.addEventListener("scroll", (event) => {
        const target = event.target;
        if (target === document) lastScroller = null;
        else if (target?.nodeType === 1 && target !== host) lastScroller = new WeakRef(target);
        schedule();
      }, {
        capture: true,
        passive: true,
        ...opts,
      });
      media?.addEventListener("change", paint, opts);
      paint();
      if (globalThis.IntersectionObserver) visibility = new IntersectionObserver(schedule);
      input.addEventListener("input", (e) => {
        if (e.isTrusted && ready()) safe(find);
      });
      root.addEventListener("keydown", (e) => safe(() => keyboard(e)));
      for (
        const type of [
          "keydown",
          "keyup",
          "keypress",
          "pointerdown",
          "pointerup",
          "mousedown",
          "mouseup",
          "click",
          "input",
          "wheel",
        ]
      ) {
        root.addEventListener(type, (e) => e.stopPropagation());
      }
      // 仅放行影子树内的按键；站点正文仍走原来的 Vimium 模式。
      const handlers = globalThis.handlerStack;
      if (handlers?.push && handlers?.remove) {
        const pass = (e) =>
          e.target === host ? handlers.passEventToPage : handlers.continueBubbling;
        handler = handlers.push({
          _name: "BrowserToolboxStudioOutline",
          keydown: pass,
          keyup: pass,
          keypress: pass,
        });
      }
      document.documentElement.append(host);
      layout();
      rebuild();
      observer = new MutationObserver((records) => {
        if (!host.isConnected || location.href !== url || body !== document.body) {
          close();
          return;
        }
        if (
          stale || reading || delay || !records.some((r) =>
            r.target !== host && (
              r.type === "childList" || r.type === "attributes" ||
              r.target.parentElement?.closest(headings)
            )
          )
        ) return;
        delay = setTimeout(() => {
          delay = 0;
          safe(() => {
            if (!closed && !same(model, scan())) markStale();
            else schedule();
          });
        }, 220);
      });
      observer.observe(document, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "hidden",
          "aria-hidden",
          "aria-level",
          "role",
          "id",
          "name",
          "class",
          "style",
          "inert",
          "open",
          "contenteditable",
        ],
      });
      input.focus({ preventScroll: true });
    } catch (e) {
      close();
      throw e;
    }
  }
  globalThis.BrowserToolboxStudioOutline = Object.freeze({
    open,
    scan,
    search,
    same,
    position,
    label,
  });
})();
