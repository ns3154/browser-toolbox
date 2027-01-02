// SPDX-License-Identifier: GPL-3.0-or-later
(function () {
  if (globalThis.BrowserToolboxPageSourceScreen) return;
  const fail = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  const clip = (v, max) => Math.max(0, Math.min(v, max));
  // 预览按预计整帧的两端向外取整。后台仍用实际返回帧裁剪，不重复乘 DPR。
  function pixelSpan(start, length, extent, dpr) {
    const pixels = Math.round(extent * dpr);
    return Math.ceil((start + length) * pixels / extent) - Math.floor(start * pixels / extent);
  }
  function placeBar(r, w, h, bw, bh) {
    const below = r.y + r.height + 8, above = r.y - bh - 8;
    const left = clip(r.x + r.width - bw, w - bw);
    if (below + bh <= h) return [left, below];
    if (above >= 0) return [left, above];
    const top = clip(r.y + r.height - bh, h - bh);
    if (r.x >= bw + 8) return [r.x - bw - 8, top];
    if (r.x + r.width + bw + 8 <= w) return [r.x + r.width + 8, top];
    // 全高选区内避开上下两排拖柄。
    return [left, clip(r.y + (r.height - bh) / 2, h - bh)];
  }
  function rectangle(ax, ay, bx, by, w, h) {
    const x = clip(Math.min(ax, bx), w - 1), y = clip(Math.min(ay, by), h - 1);
    return {
      x,
      y,
      width: Math.max(1, clip(Math.max(ax, bx), w) - x),
      height: Math.max(1, clip(Math.max(ay, by), h) - y),
    };
  }
  function dragRect(start, x, y, w, h) {
    const { r, corner, px, py } = start;
    if (!corner) return rectangle(px, py, x, y, w, h);
    const west = corner.endsWith("w"), north = corner.startsWith("n");
    const ax = west ? r.x + r.width : r.x, ay = north ? r.y + r.height : r.y;
    // 从实际按下点计算位移，点击热区边缘不会使选框跳动。越过对角时允许反向拉伸。
    return rectangle(
      ax,
      ay,
      (west ? r.x : r.x + r.width) + x - px,
      (north ? r.y : r.y + r.height) + y - py,
      w,
      h,
    );
  }
  function nudge(r, dx, dy, resize, w, h) {
    const { x, y, width, height } = r;
    if (resize) {
      return {
        x,
        y,
        width: Math.max(1, clip(width + dx, w - x)),
        height: Math.max(1, clip(height + dy, h - y)),
      };
    }
    return { ...r, x: clip(x + dx, w - width), y: clip(y + dy, h - height) };
  }
  // 仅比较当前视口坐标系，排除屏外文档总高和横向溢出标记。
  function viewGeometry(m) {
    return [m.width, m.height, m.viewWidth, m.viewHeight, m.dpr, m.x, m.y];
  }
  function watchRegion(s, initial) {
    // 选区仅绑定当前视口坐标系，不再用全局 MutationObserver 因动态 DOM 更新误中断。
    const { signal } = s.control;
    const invalidate = () => s.dirty = true;
    const expected = JSON.stringify(viewGeometry(initial));
    // 仅针对顶层文档滚动或视口坐标系实际变化的窗口 resize 失效，避免局部滚动容器或切页同尺寸空 resize 误杀选区。
    for (const type of ["scroll", "resize"]) {
      globalThis.addEventListener(type, (e) => {
        if (!e.isTrusted) return;
        if (type === "resize") {
          let changed = true;
          try {
            changed = expected !== JSON.stringify(viewGeometry(metrics()));
          } catch {
            changed = true;
          }
          if (changed) invalidate();
          return;
        }
        if (
          e.target === document || e.target === document.scrollingElement ||
          e.target === globalThis
        ) invalidate();
      }, { signal, capture: true });
    }
    s.checkRegion = () => {
      if (
        s.dirty || (!s.authorized && !s.host.isConnected) ||
        expected !== JSON.stringify(viewGeometry(metrics()))
      ) {
        s.dirty = true;
        fail("SOURCE_CHANGED");
      }
    };
    // 不再通过全局 MutationObserver 采集记录，保留空操作以兼容会话与隐藏浮层调用。
    s.afterRegionRemoval = () => {};
    s.regionStyles = () => {};
  }
  function select(s, shadow, label) {
    const initial = metrics();
    const w = Math.floor(Math.min(initial.width, initial.viewWidth || initial.width));
    const h = Math.floor(Math.min(initial.height, initial.viewHeight || initial.height));
    if (w < 1 || h < 1) fail("RESTRICTED_PAGE");
    const box = label.parentElement, [no, yes] = box.querySelectorAll("button");
    const layer = document.createElement("div"), frame = document.createElement("div");
    layer.style.cssText =
      "position:absolute;inset:0;touch-action:none;pointer-events:auto;cursor:crosshair;overflow:hidden;user-select:none";
    frame.dataset.region = "";
    frame.style.cssText =
      "position:absolute;outline:2px solid #4ade80;box-shadow:0 0 0 3px #14532d,0 0 0 200vmax #10211966;pointer-events:none";
    for (const corner of ["nw", "ne", "sw", "se"]) {
      const handle = document.createElement("div");
      handle.dataset.corner = corner;
      handle.style.cssText =
        "position:absolute;display:grid;place-items:center;width:24px;height:24px;pointer-events:auto;" +
        "cursor:" + corner + "-resize";
      handle.style[corner.startsWith("n") ? "top" : "bottom"] = "-12px";
      handle.style[corner.endsWith("w") ? "left" : "right"] = "-12px";
      const dot = document.createElement("span");
      dot.style.cssText =
        "box-sizing:border-box;width:9px;height:9px;background:white;border:2px solid #126f3b;pointer-events:none";
      handle.append(dot);
      frame.append(handle);
    }
    layer.append(frame);
    shadow.prepend(layer);
    box.style.cssText =
      "font:13px/1.4 system-ui;color:white;background:#182920;padding:4px 10px;border-radius:5px;" +
      "position:absolute;display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;" +
      "box-sizing:border-box;width:max-content;max-width:100%;max-height:100%;overflow:auto;overflow-wrap:anywhere;" +
      "pointer-events:auto;user-select:none;direction:ltr";
    box.setAttribute("aria-modal", "true");
    box.lang = s.messages.languageTag || "";
    const hint = document.createElement("span");
    hint.id = "region-help";
    hint.textContent = s.t("Drag");
    hint.style.cssText = "flex-basis:100%;color:#d6f6df;font-size:12px";
    box.prepend(hint);
    label.id = "region-size";
    label.setAttribute("role", "status");
    label.setAttribute("aria-atomic", "true");
    label.style.cssText =
      "font:13px/1.4 ui-monospace,monospace;padding-right:9px;border-right:1px solid #ffffff90";
    no.textContent = s.t("Cancel") + " (Esc)";
    yes.setAttribute("aria-label", s.t("Confirm"));
    yes.textContent = s.t("ConfirmRegion") || s.t("Confirm");
    for (const button of [no, yes]) {
      button.style.cssText =
        "font:inherit;color:white;border:0;border-radius:3px;min-height:26px;cursor:pointer;overflow-wrap:anywhere;" +
        (button === yes
          ? "background:#126f3b;padding:2px 8px;font-weight:700"
          : "background:transparent;padding:2px");
      button.setAttribute("aria-describedby", "region-help region-size");
      button.onfocus = () => button.style.outline = "2px solid #a7f3cb";
      button.onblur = () => button.style.outline = "";
    }
    const { signal } = s.control;
    function position() {
      const [x, y] = placeBar(s.region, w, h, box.offsetWidth, box.offsetHeight);
      box.style.left = x + "px";
      box.style.top = y + "px";
    }
    function set(r) {
      s.region = r;
      const { x, y, width, height } = r;
      Object.assign(frame.style, {
        left: x + "px",
        top: y + "px",
        width: width + "px",
        height: height + "px",
      });
      // 小选区按中线分割热区，后绘制的拖柄不能挡住另一角。
      const horizontal = Math.max(0, 12 - width / 2) + "px";
      const vertical = Math.max(0, 12 - height / 2) + "px";
      for (const handle of frame.children) {
        const corner = handle.dataset.corner;
        const north = corner.startsWith("n"), west = corner.endsWith("w");
        handle.style.clipPath = "inset(" + [
          north ? 0 : vertical,
          west ? horizontal : 0,
          north ? vertical : 0,
          west ? 0 : horizontal,
        ].join(" ") + ")";
      }
      const px = pixelSpan(x, width, initial.width, initial.dpr);
      const py = pixelSpan(y, height, initial.height, initial.dpr);
      label.textContent = px + " × " + py + " px";
      position();
    }
    set(
      rectangle(
        Math.floor(w / 4),
        Math.floor(h / 4),
        Math.ceil(3 * w / 4),
        Math.ceil(3 * h / 4),
        w,
        h,
      ),
    );
    if (globalThis.ResizeObserver) {
      const observer = new ResizeObserver(position);
      observer.observe(box);
      signal.addEventListener("abort", () => observer.disconnect(), { once: true });
    }
    let start;
    layer.onpointerdown = (e) => {
      if (!e.isTrusted || e.button !== 0 || start || s.authorized) return;
      e.preventDefault();
      layer.setPointerCapture(e.pointerId);
      start = {
        id: e.pointerId,
        px: e.clientX,
        py: e.clientY,
        corner: e.target.dataset.corner,
        r: s.region,
      };
      s.dragging = true;
      hint.hidden = true;
      no.focus({ preventScroll: true });
      position();
    };
    function drag(e) {
      if (!e.isTrusted || !start || start.id !== e.pointerId) return;
      if (e.type === "pointercancel" || e.type === "lostpointercapture") {
        set(start.r);
      } else if (e.clientX !== start.px || e.clientY !== start.py || start.corner) {
        set(dragRect(start, e.clientX, e.clientY, w, h));
      } else set(start.r);
      if (e.type !== "pointermove") {
        start = null;
        s.dragging = false;
      }
    }
    layer.onpointermove =
      layer.onpointerup =
      layer.onpointercancel =
      layer.onlostpointercapture =
        drag;
    globalThis.addEventListener("keydown", (e) => {
      if (!e.isTrusted || s.authorized || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) {
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        e.stopImmediatePropagation();
        hint.hidden = false;
        position();
        const target = shadow.activeElement === no ? yes : no;
        target.focus({ preventScroll: true });
        if (box.scrollHeight > box.clientHeight) box.scrollTop = target.offsetTop - 4;
        return;
      }
      const move =
        { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!move || !shadow.activeElement) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!start) set(nudge(s.region, ...move, e.shiftKey, w, h));
    }, { capture: true, signal });
    watchRegion(s, initial);
  }
  function metrics() {
    const v = globalThis.visualViewport, r = document.scrollingElement;
    if (!r || v && (v.scale !== 1 || v.offsetTop || v.offsetLeft)) fail("RESTRICTED_PAGE");
    return {
      width: innerWidth,
      height: innerHeight,
      viewWidth: v?.width || r.clientWidth,
      viewHeight: v?.height || r.clientHeight,
      dpr: devicePixelRatio,
      x: scrollX,
      y: scrollY,
      total: r.scrollHeight,
      wide: r.scrollWidth > r.clientWidth + 1,
    };
  }
  function change(s, el, name, value) {
    const old = el.style.getPropertyValue(name), priority = el.style.getPropertyPriority(name);
    el.style.setProperty(name, value, "important");
    s.undo.push(() => {
      if (
        el.style.getPropertyValue(name) === value &&
        el.style.getPropertyPriority(name) === "important"
      ) {
        if (old) el.style.setProperty(name, old, priority);
        else el.style.removeProperty(name);
      }
    });
  }
  function setup(s) {
    s.undo = [];
    const full = s.scope === "full";
    const anchor = document.elementFromPoint(innerWidth / 2, innerHeight / 3);
    const top = anchor?.getBoundingClientRect().top;
    s.control.signal.addEventListener("abort", () => {
      s.observer?.disconnect();
      if (full) {
        const y =
          anchor?.isConnected && ![document.body, document.documentElement].includes(anchor) &&
            getComputedStyle(anchor).position !== "fixed"
            ? scrollY + anchor.getBoundingClientRect().top - top
            : s.y;
        scrollTo({ left: s.x, top: y, behavior: "instant" });
      }
      for (const undo of s.undo.reverse()) undo();
      // 正式会话统一恢复焦点，独立调用才自行恢复。
      if (!s.screen) s.focus?.focus?.({ preventScroll: true });
    }, { once: true });
    const hidden = s.regionStyles && new Set();
    for (const el of document.querySelectorAll(".vimium-reset,[style*='--bt-panel-width']")) {
      if (
        el.shadowRoot?.querySelector("iframe")?.src?.startsWith(chrome.runtime.getURL("")) ||
        el.style.getPropertyValue("--bt-panel-width")
      ) {
        hidden?.add(el);
        change(s, el, "visibility", "hidden");
      }
    }
    s.regionStyles?.(hidden);
    if (!full) return;
    const root = document.scrollingElement;
    change(s, root, "scroll-behavior", "auto");
    change(s, root, "scroll-snap-type", "none");
    s.fixed = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let count = 0;
    for (let el = walker.nextNode(); el; el = walker.nextNode()) {
      if (++count > 50000) fail("LIMIT_EXCEEDED");
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none") continue;
      if (style.position === "sticky" || style.position === "fixed") {
        const rect = el.getBoundingClientRect();
        if (rect.height && rect.width) {
          if (rect.height > innerHeight / 3) {
            // 超大固定遮罩或过高的吸顶层不猜测被遮挡像素。
            s.limited = true;
          } else if (rect.top <= 16) {
            // 顶部固定栏或顶部吸顶栏：首帧后隐藏并计入页头高度，结束按原值恢复。
            s.fixed.push(el);
            s.head = Math.max(s.head || 0, rect.bottom);
          } else if (style.position === "fixed" && rect.width <= 160 && rect.height <= 240) {
            // 角落小悬浮按钮/工具球：首帧后隐藏且结束恢复，不拉高页头。
            s.fixed.push(el);
          } else {
            // 宽固定底栏或页面中下部粘性覆盖层仍视为受限。
            s.limited = true;
          }
        }
      }
      if (
        /^(scroll|auto)$/.test(style.overflowY) &&
        el.clientWidth >= innerWidth * 0.6 &&
        el.clientHeight >= innerHeight * 0.5 &&
        el.scrollHeight > el.clientHeight + 20
      ) s.limited = true;
    }
    // 仅监听虚拟列表行复用属性，避免懒加载、吸顶样式和倒计时等普通变动误报。
    s.observer = new MutationObserver(() => s.dirty = true);
    s.observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["data-index", "aria-rowindex"],
    });
  }
  async function stable(s) {
    const before = metrics();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" })),
        1500,
      );
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve();
        })
      );
    });
    s.check();
    const after = metrics();
    if (
      document.hidden || s.dirty ||
      JSON.stringify(viewGeometry(before)) !== JSON.stringify(viewGeometry(after))
    ) {
      fail("SOURCE_CHANGED");
    }
    return { ...after, region: s.region, limited: !!s.limited, head: s.head || 0 };
  }
  async function run(s, op, data) {
    if (op === "measure") {
      setup(s);
      return await stable(s);
    }
    if (op === "move") {
      if (s.scope === "full") {
        if (data.y > 0 && !s.masked) {
          for (const el of s.fixed) change(s, el, "visibility", "hidden");
          s.masked = true;
        }
        scrollTo({ left: 0, top: data.y, behavior: "instant" });
      }
      return await stable(s);
    }
    if (op === "hide") {
      s.host.style.setProperty("display", "none", "important");
      return await stable(s);
    }
    if (op === "show") {
      const m = await stable(s);
      s.host.style.setProperty("display", "block", "important");
      return m;
    }
    fail("INVALID_OPTIONS");
  }
  globalThis.BrowserToolboxPageSourceScreen = Object.freeze({ select, run });
})();
