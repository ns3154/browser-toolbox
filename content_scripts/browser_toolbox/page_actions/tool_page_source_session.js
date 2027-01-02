// SPDX-License-Identifier: GPL-3.0-or-later
// 仅供扩展隔离世界的固定调用使用。网页脚本不能通过自定义事件确认或读取结果。
(function () {
  if (globalThis.BrowserToolboxPageSourceSession) return;
  const sessions = new Map();
  // 恢复原布局之后只记变动信号。两段之间即使等高替换，旧边界也不再有效。
  let checkpoint;
  function watchBoundary(key) {
    checkpoint?.stop();
    const observer = new MutationObserver(stop);
    const timer = setTimeout(stop, 120000);
    function stop() {
      observer.disconnect();
      clearTimeout(timer);
      globalThis.removeEventListener("pagehide", stop);
      if (checkpoint?.key === key) checkpoint = null;
    }
    checkpoint = { key, stop, observer };
    observer.observe(document.documentElement, {
      subtree: true,
      attributes: true,
      childList: true,
      characterData: true,
    });
    globalThis.addEventListener("pagehide", stop, { once: true });
  }
  const fail = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  const read = globalThis.BrowserToolboxPageSourceRead;
  const chunk = 180 * 1024;
  // 仅记选区端点，不取正文。原网页已换焦点或另有选区时不覆盖。
  function rememberSelection() {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    return () => {
      if (!selection.isCollapsed || !anchorNode?.isConnected || !focusNode?.isConnected) return;
      try {
        selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      } catch {
        // 页面改写导致偏移失效，不能猜测新范围。
      }
    };
  }
  function dispose(s) {
    if (!s) return;
    clearTimeout(s.timer);
    const restore = s.screen &&
      (document.activeElement === s.host || document.activeElement === document.body) &&
      (rememberSelection() || s.restoreSelection);
    s.control.abort();
    s.host?.remove();
    if (restore) restore();
    s.images.clear();
    s.positions.clear();
    s.bytes = null;
    sessions.delete(s.key);
  }
  function show(s) {
    const host = s.host = document.createElement("div");
    host.style.cssText =
      "all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;display:block!important";
    const shadow = host.attachShadow({ mode: "closed" });
    const box = document.createElement("section");
    box.style.cssText =
      "font:15px/1.5 system-ui;color:#1d352c;background:#fff;border:1px solid #90ab9d;box-shadow:0 5px 24px #0003;padding:15px;border-radius:10px;position:absolute;top:12px;left:50%;transform:translateX(-50%);width:max-content;max-width:85%;overflow-wrap:anywhere;pointer-events:auto";
    box.setAttribute("role", "dialog");
    const label = document.createElement("strong");
    label.textContent = s.t(s.action) + " · " +
      s.t(({ url: "Address", outline: "Section" })[s.scope] || s.scope);
    box.setAttribute("aria-label", label.textContent);
    box.append(label);
    const button = (key, run) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = s.t(key);
      button.style.cssText =
        "font:inherit;padding:6px 14px;margin:4px;border:1px solid #307a54;border-radius:5px;cursor:pointer;background:#fff;color:#165c3a";
      button.onmousedown = (e) => e.preventDefault();
      button.onclick = (e) => {
        if (!e.isTrusted || !host.isConnected || document.hidden) return;
        e.stopPropagation();
        run();
      };
      box.append(button);
      return button;
    };
    const cancel = () => {
      s.cancelled = true;
      dispose(s);
    };
    const no = button("Cancel", cancel);
    const yes = button("Confirm", () => {
      if (!s.ready || s.authorized) return;
      try {
        s.check();
        read.recheck(s.saved);
        if (s.scope === "region" && (!s.region || s.dragging)) return;
        // 排队期间不能把用户确认的可见区域换成另一段。
        if (s.screen) {
          s.x = scrollX;
          s.y = scrollY;
        }
        s.authorized = true;
        if (s.scope === "full") {
          label.textContent = s.t("Full");
          yes.remove();
          no.textContent = s.t("Stop");
        } else {
          host.remove();
          s.afterRegionRemoval?.();
        }
      } catch (e) {
        s.problem = e.code || "SOURCE_CHANGED";
        host.remove();
      }
    });
    yes.style.background = "#146e45";
    yes.style.color = "white";
    shadow.append(box);
    document.documentElement.append(host);
    if (s.scope === "region") globalThis.BrowserToolboxPageSourceScreen.select(s, shadow, label);
    for (const type of ["keydown", "keypress", "keyup", "pointerdown", "pointerup", "click"]) {
      shadow.addEventListener(type, (e) => e.stopPropagation());
    }
    const options = { capture: true, signal: s.control.signal };
    globalThis.addEventListener("keydown", (e) => {
      if (!e.isTrusted) return;
      if (e.key === "Escape" && (!s.authorized || s.screen)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancel();
      }
    }, options);
    if (!s.saved) no.focus({ preventScroll: true });
    s.ready = true;
  }
  function begin(data) {
    if ([...sessions.values()].some((s) => !s.retained)) fail("BUSY");
    if (sessions.size >= 3) dispose(sessions.values().next().value);
    const { key, scope, messages } = data;
    const saved = scope === "selection" ? read.selection() : null;
    const focus = document.activeElement;
    const s = {
      ...data,
      saved,
      focus,
      restoreSelection: ["visible", "full", "region"].includes(scope) ? rememberSelection() : null,
      restore: ["outline", "page", "selection"].includes(scope) && data.action !== "Links"
        ? read.returnPoint()
        : null,
      x: scrollX,
      y: scrollY,
      control: new AbortController(),
      images: new Map(),
      positions: new Map(),
      screen: ["visible", "full", "region"].includes(scope),
      t: (key) => messages["studioPageSource" + key[0].toUpperCase() + key.slice(1)],
      check() {
        if (s.problem) fail(s.problem);
        if (s.control.signal.aborted) fail("CANCELLED");
        s.checkRegion?.();
        if (s.screen && s.authorized && !s.undo && (scrollX !== s.x || scrollY !== s.y)) {
          fail("SOURCE_CHANGED");
        }
        if (location.href !== s.url || Date.now() >= s.until) fail("SOURCE_CHANGED");
      },
    };
    sessions.set(key, s);
    s.timer = setTimeout(() => dispose(s), Math.max(0, data.until - Date.now()));
    globalThis.addEventListener("pagehide", () => dispose(s), {
      once: true,
      signal: s.control.signal,
    });
    s.control.signal.addEventListener("abort", () => {
      if (
        !s.retained &&
        (s.host?.contains(document.activeElement) || document.activeElement === document.body)
      ) {
        focus?.focus?.({ preventScroll: true });
      }
    });
    try {
      s.check();
      show(s);
    } catch (e) {
      dispose(s);
      throw e;
    }
  }
  function pack(s, value) {
    s.bytes = new TextEncoder().encode(JSON.stringify(value));
    if (s.bytes.length > 10485760) fail("LIMIT_EXCEEDED");
    return { size: s.bytes.length };
  }
  async function operation(op, data) {
    if (op === "begin") {
      if (data.previous) {
        if (checkpoint?.key !== data.previous || checkpoint.observer.takeRecords().length) {
          fail("SOURCE_CHANGED");
        }
        checkpoint.stop();
      }
      begin(data);
      return true;
    }
    const s = sessions.get(data.key);
    if (op === "close") {
      dispose(s);
      return true;
    }
    if (!s) fail("CANCELLED");
    s.check();
    if (op === "status") return { authorized: !!s.authorized, chapter: !!s.chapter };
    if (!s.authorized) fail("RESTRICTED_PAGE");
    if (!s.retained && document.hidden) fail("SOURCE_CHANGED");
    if (op === "checkpoint") {
      if (s.scope !== "full" || s.dirty) fail("SOURCE_CHANGED");
      dispose(s);
      watchBoundary(s.key);
      return true;
    }
    if (op === "outline") {
      s.outlineControl = new AbortController();
      s.control.signal.addEventListener("abort", () => s.outlineControl.abort(), { once: true });
      globalThis.BrowserToolboxStudioOutline.open({
        theme: s.theme,
        messages: s.outline,
        returnFocus: s.focus?.ownerDocument === document && s.focus.isConnected ? s.focus : null,
        signal: s.outlineControl.signal,
        onClose: () => {
          if (!s.chapter && !s.retained) dispose(s);
        },
        onRead: ({ element }) => {
          if (s.chapter) return;
          try {
            s.check();
            const images = new Map();
            const result = read.chapter(element, s.positions, images);
            s.chapter = read.copies(images, s.images, s.check).then(() => {
              s.check();
              read.verifyAnchors(result, s.positions);
              return pack(s, result);
            })
              .catch((e) => {
                s.problem = e.code || "SOURCE_CHANGED";
              });
          } catch (e) {
            s.problem = e.code || "SOURCE_CHANGED";
          }
        },
      });
      return true;
    }
    if (op === "read") {
      if (s.scope === "outline") return await s.chapter;
      return pack(
        s,
        s.action === "Links"
          ? read.links(s.saved)
          : await read.read(s.scope, s.saved, s.positions, s.images, s.check),
      );
    }
    if (op === "retain") {
      s.retained = true;
      s.bytes = null;
      s.saved = null;
      s.host.remove();
      s.outlineControl?.abort();
      s.control.signal.throwIfAborted();
      s.chapter = null;
      s.focus = null;
      return true;
    }
    if (op === "image") {
      const blob = s.images.get(data.assetId);
      if (!blob) fail("IMAGE_UNAVAILABLE");
      s.bytes = new Uint8Array(await blob.arrayBuffer());
      return { size: s.bytes.length };
    }
    if (op === "clear") {
      s.bytes = null;
      return true;
    }
    if (op === "part") {
      const offset = data.seq * chunk;
      let raw = "";
      for (let i = offset; i < Math.min(offset + chunk, s.bytes.length); i += 8192) {
        raw += String.fromCharCode(...s.bytes.subarray(i, Math.min(i + 8192, offset + chunk)));
      }
      return btoa(raw);
    }
    if (op === "locate") {
      const el = s.positions.get(data.blockId)?.deref();
      if (!s.retained || !s.restore) fail("RESTRICTED_PAGE");
      const result = s.restore(el);
      s.check();
      return result;
    }
    if (s.screen) return await globalThis.BrowserToolboxPageSourceScreen.run(s, op, data);
    fail("INVALID_OPTIONS");
  }
  globalThis.BrowserToolboxPageSourceSession = async (op, data) => {
    try {
      return { ok: true, value: await operation(op, data) };
    } catch (e) {
      return { ok: false, code: typeof e.code === "string" ? e.code : "SOURCE_CHANGED" };
    }
  };
})();
