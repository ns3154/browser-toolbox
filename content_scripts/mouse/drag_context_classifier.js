// 超级拖拽上下文分类器。文件上传、编辑器和密码框优先走浏览器原生行为。
(function () {
  const blockedProtocols = new Set(["javascript:", "data:", "blob:"]);
  const resizeCursors = new Set([
    "col-resize",
    "row-resize",
    "n-resize",
    "s-resize",
    "e-resize",
    "w-resize",
    "ne-resize",
    "nw-resize",
    "se-resize",
    "sw-resize",
    "ew-resize",
    "ns-resize",
    "nesw-resize",
    "nwse-resize",
  ]);
  const panCursors = new Set([
    "grab",
    "-webkit-grab",
    "grabbing",
    "-webkit-grabbing",
    "move",
    "all-scroll",
  ]);
  const zoomedImageCursors = new Set([
    "zoom-out",
    "-webkit-zoom-out",
  ]);
  const nativeResizeHandleSize = 16;

  function parentElement(element) {
    if (!element) return null;
    if (element.parentElement) return element.parentElement;
    return element.getRootNode?.().host || null;
  }

  function closest(element, selector) {
    let current = element;
    while (current) {
      if (current.matches?.(selector)) return current;
      current = parentElement(current);
    }
    return null;
  }

  function eventTarget(target, composedPath) {
    return (Array.isArray(composedPath)
      ? composedPath.find((item) => item?.nodeType === 1)
      : null) || target;
  }

  function selectedTextAtTarget(selection, target, composedPath = [], point = null) {
    const text = selection?.toString?.() || "";
    const actualTarget = eventTarget(target, composedPath);
    if (!text || !actualTarget) return "";
    // 旧选区不能把在其他控件上开始的普通拖动误判为文字拖拽。
    if (typeof selection.getRangeAt === "function" && Number.isInteger(selection.rangeCount)) {
      let intersects = false;
      let measured = false;
      let containsPoint = false;
      for (let index = 0; index < selection.rangeCount; index++) {
        const range = selection.getRangeAt(index);
        if (range.intersectsNode(actualTarget)) {
          intersects = true;
          if (Number.isFinite(point?.x) && Number.isFinite(point?.y) &&
              typeof range.getClientRects === "function") {
            measured = true;
            for (const rect of range.getClientRects()) {
              if (point.x >= rect.left && point.x <= rect.right &&
                  point.y >= rect.top && point.y <= rect.bottom &&
                  rect.right > rect.left && rect.bottom > rect.top) {
                containsPoint = true;
                break;
              }
            }
            if (containsPoint) break;
          }
        }
      }
      if (!intersects) return "";
      // 同一个段落可能同时包含旧选区与其他控件；还须确认按下位置处于选中文本的可见片段。
      if (Number.isFinite(point?.x) && Number.isFinite(point?.y) && (!measured || !containsPoint)) return "";
    }
    return text;
  }

  function readNativeCursor(target, view, customCursorStyle = null) {
    const targetStyle = view.getComputedStyle(target);
    const rawCursor = typeof targetStyle?.cursor === "string" ? targetStyle.cursor : "";
    const cursor = rawCursor.split(",").at(-1).trim();
    const cursorSheet = customCursorStyle?.sheet;
    if (cursorSheet && !cursorSheet.disabled && rawCursor.includes("url(")) {
      try {
        // 自定义指针会覆盖站点原生光标，短暂关闭自定义样式读取原光标后立即恢复。
        cursorSheet.disabled = true;
        const nativeRaw = view.getComputedStyle(target)?.cursor;
        return {
          targetStyle,
          cursor: (typeof nativeRaw === "string" ? nativeRaw : "").split(",").at(-1).trim(),
        };
      } finally {
        cursorSheet.disabled = false;
      }
    }
    return { targetStyle, cursor };
  }

  function parseScaleToken(token) {
    if (typeof token !== "string") return 1;
    const trimmed = token.trim();
    if (!trimmed) return 1;
    const value = trimmed.endsWith("%") ? parseFloat(trimmed) / 100 : parseFloat(trimmed);
    return Number.isFinite(value) && value > 0 ? Math.abs(value) : 1;
  }

  function readElementScale(style) {
    let scaleX = 1;
    let scaleY = 1;
    const transform = typeof style?.transform === "string" ? style.transform.trim() : "";
    if (transform && transform !== "none") {
      const matrix2d = transform.match(/^matrix\(([^)]+)\)$/);
      const matrix3d = !matrix2d ? transform.match(/^matrix3d\(([^)]+)\)$/) : null;
      if (matrix2d) {
        const values = matrix2d[1].split(",").map((part) => parseFloat(part.trim()));
        if (values.length >= 4 && values.slice(0, 4).every(Number.isFinite)) {
          scaleX *= Math.hypot(values[0], values[1]);
          scaleY *= Math.hypot(values[2], values[3]);
        }
      } else if (matrix3d) {
        const values = matrix3d[1].split(",").map((part) => parseFloat(part.trim()));
        if (values.length === 16 && values.every(Number.isFinite)) {
          scaleX *= Math.hypot(values[0], values[1], values[2]);
          scaleY *= Math.hypot(values[4], values[5], values[6]);
        }
      } else {
        // 测试环境或未计算矩阵的样式字符串，回退解析 scale()/scale3d()/scaleX()/scaleY()。
        const pattern = /\b(scale3d|scaleX|scaleY|scale)\(([^)]+)\)/g;
        for (const match of transform.matchAll(pattern)) {
          const kind = match[1];
          const args = match[2].split(",").map((part) => parseScaleToken(part));
          if (kind === "scaleX") scaleX *= args[0] ?? 1;
          else if (kind === "scaleY") scaleY *= args[0] ?? 1;
          else if (kind === "scale3d") {
            scaleX *= args[0] ?? 1;
            scaleY *= args[1] ?? 1;
          } else {
            scaleX *= args[0] ?? 1;
            scaleY *= args[1] ?? args[0] ?? 1;
          }
        }
      }
    }
    const cssScale = typeof style?.scale === "string" ? style.scale.trim() : "";
    if (cssScale && cssScale !== "none") {
      const parts = cssScale.split(/\s+/);
      scaleX *= parseScaleToken(parts[0]);
      scaleY *= parseScaleToken(parts[1] ?? parts[0]);
    }
    const cssZoom = typeof style?.zoom === "string" ? style.zoom.trim() : "";
    if (cssZoom && cssZoom !== "normal" && cssZoom !== "1") {
      const zoom = parseScaleToken(cssZoom);
      scaleX *= zoom;
      scaleY *= zoom;
    }
    return { scaleX, scaleY };
  }

  function isOverlayContainer(element, style, rect, viewportWidth, viewportHeight) {
    if (element.matches?.("dialog, [role='dialog'], [aria-modal='true']")) return true;
    if (style?.position === "fixed" && viewportWidth > 0 && viewportHeight > 0) {
      if (rect && rect.width > 0 && rect.height > 0) {
        return rect.width >= viewportWidth * 0.5 && rect.height >= viewportHeight * 0.5;
      }
    }
    return false;
  }

  function isResizeHandle(event, customCursorStyle = null) {
    const target = eventTarget(event.target, event.composedPath?.());
    const view = target?.ownerDocument?.defaultView;
    if (!target || typeof view?.getComputedStyle !== "function") return false;
    const { targetStyle, cursor } = readNativeCursor(target, view, customCursorStyle);
    if (resizeCursors.has(cursor)) return true;
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return false;

    for (let element = target; element; element = parentElement(element)) {
      if (typeof element.getBoundingClientRect !== "function") continue;
      const style = element === target ? targetStyle : view.getComputedStyle(element);
      if (!style.resize || style.resize === "none") continue;
      if (
        ["visible", "clip", ""].includes(style.overflowX || style.overflow) &&
        ["visible", "clip", ""].includes(style.overflowY || style.overflow)
      ) continue;
      const rect = element.getBoundingClientRect();
      const scaleX = element.offsetWidth ? rect.width / element.offsetWidth : 1;
      const scaleY = element.offsetHeight ? rect.height / element.offsetHeight : 1;
      const bottomEdge = rect.bottom - (parseFloat(style.borderBottomWidth) || 0) * scaleY;
      const bottom = event.clientY >= bottomEdge - nativeResizeHandleSize * scaleY &&
        event.clientY <= bottomEdge;
      const sideEdge = style.direction === "rtl"
        ? rect.left + (parseFloat(style.borderLeftWidth) || 0) * scaleX
        : rect.right - (parseFloat(style.borderRightWidth) || 0) * scaleX;
      const side = style.direction === "rtl"
        ? event.clientX >= sideEdge && event.clientX <= sideEdge + nativeResizeHandleSize * scaleX
        : event.clientX <= sideEdge && event.clientX >= sideEdge - nativeResizeHandleSize * scaleX;
      // 浏览器原生缩放角标位于滚动容器的底角；容器其他位置仍可拖拽文字、链接和图片。
      if (bottom && side) return true;
    }
    return false;
  }

  function isPannableImage(event, customCursorStyle = null) {
    const target = eventTarget(event.target, event.composedPath?.());
    const image = closest(target, "img[src], picture img");
    const doc = image?.ownerDocument;
    const view = doc?.defaultView;
    if (!image || typeof view?.getComputedStyle !== "function") return false;
    const { cursor } = readNativeCursor(target, view, customCursorStyle);
    // 抓取、移动或放大后的缩小光标均表明图片处于可平移或已放大查看状态。
    if (panCursors.has(cursor) || zoomedImageCursors.has(cursor)) return true;

    const imgRect = typeof image.getBoundingClientRect === "function"
      ? image.getBoundingClientRect()
      : null;
    const hasImgRect = Boolean(imgRect && imgRect.width > 0 && imgRect.height > 0);
    const viewportWidth = view.innerWidth || doc.documentElement?.clientWidth || 0;
    const viewportHeight = view.innerHeight || doc.documentElement?.clientHeight || 0;
    if (hasImgRect && viewportWidth > 0 && imgRect.width > viewportWidth + 2) {
      // 图片实际渲染宽度已超过视口，横向拖动用于平移查看而非超级拖拽。
      return true;
    }

    const imageMarkedNonDraggable = image.getAttribute?.("draggable") === "false";
    let totalScaleX = 1;
    let totalScaleY = 1;
    let inOverlay = false;
    let clippedInAncestor = false;

    for (
      let element = image;
      element && element !== doc.body && element !== doc.documentElement;
      element = parentElement(element)
    ) {
      const style = view.getComputedStyle(element);
      const touchAction = (
        typeof style.touchAction === "string"
          ? style.touchAction
          : style.getPropertyValue?.("touch-action") || ""
      ).trim();
      if (touchAction === "none") return true;
      const elementScale = readElementScale(style);
      totalScaleX *= elementScale.scaleX;
      totalScaleY *= elementScale.scaleY;

      if (element === image) continue;
      const rect = typeof element.getBoundingClientRect === "function"
        ? element.getBoundingClientRect()
        : null;
      const hasRect = Boolean(rect && rect.width > 0 && rect.height > 0);
      const overlay = isOverlayContainer(element, style, rect, viewportWidth, viewportHeight);
      if (overlay) inOverlay = true;
      if (!hasImgRect || !hasRect) continue;

      const overflowX = style.overflowX || style.overflow || "";
      const overflowY = style.overflowY || style.overflow || "";
      const overflowsWidth = imgRect.width > rect.width + 2;
      const overflowsHeight = imgRect.height > rect.height + 2;
      if ((overflowX === "auto" || overflowX === "scroll") && overflowsWidth) {
        return true;
      }
      if (overlay && (overflowsWidth || overflowsHeight)) {
        return true;
      }
      if (
        (["hidden", "clip", "auto", "scroll"].includes(overflowX) ||
          ["hidden", "clip", "auto", "scroll"].includes(overflowY)) &&
        (overflowsWidth || overflowsHeight)
      ) {
        clippedInAncestor = true;
        if (
          imageMarkedNonDraggable &&
          (imgRect.width > rect.width + 16 || imgRect.height > rect.height + 16)
        ) {
          return true;
        }
      }
    }

    const maxScale = Math.max(totalScaleX, totalScaleY);
    if (inOverlay) {
      // 预览弹窗内的图片只要经过缩放或超出容器/视口，左键拖动即交给预览平移。
      if (maxScale > 1.02 || clippedInAncestor) return true;
      if (hasImgRect && viewportHeight > 0 && imgRect.height > viewportHeight + 2) return true;
    } else if (maxScale > 1.15) {
      // 普通页面阈值略高于常见卡片悬停微放大（1.02~1.1），避免误伤常规图片超级拖拽。
      return true;
    }
    return false;
  }

  function isNativeDragInteraction(event, contextType, customCursorStyle = null) {
    if (isResizeHandle(event, customCursorStyle)) return true;
    const target = eventTarget(event.target, event.composedPath?.());
    const view = target?.ownerDocument?.defaultView;
    if (target && typeof view?.getComputedStyle === "function") {
      const { cursor } = readNativeCursor(target, view, customCursorStyle);
      if (panCursors.has(cursor)) return true;
    }
    if (contextType === "IMAGE" && isPannableImage(event, customCursorStyle)) return true;
    return false;
  }

  function safeUrl(value) {
    try {
      const url = new URL(value, globalThis.location?.href || "https://browsertoolbox.invalid/");
      if (blockedProtocols.has(url.protocol)) return null;
      if (!globalThis.BrowserToolboxCommandInvocation?.isAllowedUrl(url.href)) return null;
      return url.href;
    } catch (_) {
      return null;
    }
  }

  const editorSelector = "textarea, select, [contenteditable='true' i], [contenteditable=''], " +
    "[contenteditable='plaintext-only' i], .monaco-editor, .CodeMirror, .cm-editor, .ace_editor";

  // 按事件路径逐节点检查。画布、嵌入视图和按钮类输入仅保留原有的拖拽保护。
  function isEditorTarget(target) {
    if (target?.nodeType !== 1) return false;
    if (target.localName === "input") {
      return !["button", "submit", "reset", "image"].includes(target.type);
    }
    return target.isContentEditable === true || target.matches?.(editorSelector) === true;
  }

  function isProtectedTarget(target, composedPath = []) {
    // 插槽所在的编辑器可能只出现在事件路径中，不在分配给插槽的节点的父链上。
    return Boolean(closest(target, editorSelector + ", input, canvas, webview")) ||
      (Array.isArray(composedPath) && composedPath.some(isEditorTarget));
  }

  function classify(target, selectedText = "", dataTransfer = null, composedPath = []) {
    const actualTarget = eventTarget(target, composedPath);
    if (!actualTarget || isProtectedTarget(actualTarget, composedPath)) {
      return { type: "UNSUPPORTED_NATIVE_DRAG", reason: "protected-target" };
    }
    if (dataTransfer?.files?.length) {
      return { type: "UNSUPPORTED_NATIVE_DRAG", reason: "file-drag" };
    }
    const link = closest(actualTarget, "a[href], area[href]");
    if (link) {
      const linkUrl = safeUrl(link.href || link.getAttribute("href"));
      if (!linkUrl) return { type: "UNSUPPORTED_NATIVE_DRAG", reason: "invalid-link" };
      return {
        type: "LINK",
        linkUrl,
        linkText: (link.innerText || link.textContent || "").trim().slice(0, 4096),
      };
    }
    const image = closest(actualTarget, "img[src], picture img");
    if (image) {
      const imageUrl = safeUrl(image.currentSrc || image.src);
      if (!imageUrl) return { type: "UNSUPPORTED_NATIVE_DRAG", reason: "invalid-image" };
      return { type: "IMAGE", imageUrl };
    }
    if (closest(actualTarget, "[draggable='true']")) {
      return { type: "UNSUPPORTED_NATIVE_DRAG", reason: "custom-draggable" };
    }
    const text = typeof selectedText === "string" ? selectedText.trim().slice(0, 16384) : "";
    if (text && !closest(actualTarget, "input, textarea, [contenteditable]")) {
      return { type: "SELECTED_TEXT", selectedText: text };
    }
    return { type: "UNSUPPORTED_NATIVE_DRAG", reason: "no-supported-object" };
  }

  globalThis.BrowserToolboxDragContextClassifier = Object.freeze({
    classify,
    safeUrl,
    isEditorTarget,
    isProtectedTarget,
    isResizeHandle,
    isPannableImage,
    isNativeDragInteraction,
    selectedTextAtTarget,
  });
})();
