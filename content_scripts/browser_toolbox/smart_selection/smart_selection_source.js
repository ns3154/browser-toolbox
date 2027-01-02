// SPDX-License-Identifier: GPL-3.0-or-later
// 只保存单一来源文档中的真实范围；保护检查覆盖范围经过的每个节点。
(function () {
  const protectedTags = new Set([
    "INPUT",
    "TEXTAREA",
    "SELECT",
    "OPTION",
    "BUTTON",
    "CANVAS",
    "IFRAME",
    "FRAME",
    "OBJECT",
    "EMBED",
    "VIDEO",
    "AUDIO",
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
  ]);
  const limit = 50000;

  function protectedElement(element, view) {
    const editable = element.getAttribute("contenteditable");
    const role = (element.getAttribute("role") || "").toLowerCase();
    if (
      protectedTags.has(element.tagName) || element.hidden || element.hasAttribute("inert") ||
      element.getAttribute("aria-hidden") === "true" ||
      (editable !== null && editable.toLowerCase() !== "false") || element.isContentEditable ||
      ["textbox", "searchbox"].includes(role) || element.classList.contains("vimium-reset") ||
      element.matches(".CodeMirror, .monaco-editor, .ace_editor, .cm-editor")
    ) return true;
    if (element.tagName === "DETAILS" && !element.hasAttribute("open")) return true;
    try {
      const style = view.getComputedStyle(element);
      return style.display === "none" || style.visibility === "hidden" ||
        style.visibility === "collapse" || style.contentVisibility === "hidden" ||
        (style.opacity !== "" && Number(style.opacity) === 0);
    } catch (_) {
      return true;
    }
  }

  function safeAncestors(node, document) {
    let element = node.nodeType === 1 ? node : node.parentElement;
    while (element) {
      if (protectedElement(element, document.defaultView)) return false;
      element = element.parentElement;
    }
    return node.getRootNode() === document;
  }

  function forRange(range, document, fn) {
    const root = range.commonAncestorContainer;
    function after(node) {
      while (node && node !== root) {
        if (node.nextSibling) return node.nextSibling;
        node = node.parentNode;
      }
      return null;
    }
    const start = range.startContainer;
    const end = range.endContainer;
    let node = start.nodeType === 1 ? start.childNodes[range.startOffset] || after(start) : start;
    const stop = end.nodeType === 1 ? end.childNodes[range.endOffset] || after(end) : after(end);
    let visited = 0;
    while (node && node !== stop) {
      if (++visited > limit || fn(node) === false) return false;
      node = node.firstChild || after(node);
    }
    return node === stop;
  }

  function safeRange(range, document) {
    if (
      !range || range.collapsed || !range.startContainer.isConnected ||
      !range.endContainer.isConnected || !safeAncestors(range.startContainer, document) ||
      !safeAncestors(range.endContainer, document) ||
      !safeAncestors(range.commonAncestorContainer, document)
    ) return false;
    return forRange(range, document, (node) => {
      if (node.nodeType === 1 && protectedElement(node, document.defaultView)) return false;
      if (node.nodeType === 3 && !safeAncestors(node, document)) return false;
      return true;
    });
  }

  function current(document, { deferText = false, watch = false } = {}) {
    const selection = document.defaultView.getSelection();
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0).cloneRange();
    if (!safeRange(range, document)) return null;
    const snapshot = {
      range,
      text: deferText ? null : selection.toString(),
      rangeText: deferText ? null : range.toString(),
      start: range.startContainer,
      startOffset: range.startOffset,
      end: range.endContainer,
      endOffset: range.endOffset,
      url: document.location.href,
      anchorNode: selection.anchorNode,
      anchorOffset: selection.anchorOffset,
      focusNode: selection.focusNode,
      focusOffset: selection.focusOffset,
      previousElement: document.activeElement,
      created: Date.now(),
      changed: false,
    };
    if (!deferText && !snapshot.text) return null;
    if (deferText || watch) {
      // 面板捕获不序列化正文；同步观察修改，读取前连同未投递记录一起复核。
      const observer = new document.defaultView.MutationObserver(() => {
        snapshot.changed = true;
      });
      observer.observe(range.commonAncestorContainer, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "contenteditable",
          "hidden",
          "aria-hidden",
          "inert",
          "class",
          "style",
          "open",
        ],
      });
      snapshot.observer = observer;
    }
    return snapshot;
  }

  function pointInside(snapshot, event, document) {
    if (!event?.isTrusted || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) {
      return false;
    }
    if (event.target && !safeAncestors(event.target, document)) return false;
    try {
      let hit = false;
      if (
        !forRange(snapshot.range, document, (node) => {
          if (node.nodeType !== 3 || !node.length) return true;
          const range = document.createRange();
          range.setStart(node, node === snapshot.start ? snapshot.startOffset : 0);
          range.setEnd(node, node === snapshot.end ? snapshot.endOffset : node.length);
          for (const rect of range.getClientRects()) {
            const visible = clip(rect, node, document.defaultView);
            if (
              visible && event.clientX >= visible.left && event.clientX <= visible.right &&
              event.clientY >= visible.top && event.clientY <= visible.bottom
            ) hit = true;
          }
          return true;
        }) || !hit
      ) return false;
      const caret = document.caretPositionFromPoint?.(event.clientX, event.clientY);
      if (caret) return snapshot.range.isPointInRange(caret.offsetNode, caret.offset);
      const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      return Boolean(
        range && snapshot.range.isPointInRange(range.startContainer, range.startOffset),
      );
    } catch (_) {
      return false;
    }
  }

  function sameSelection(selection, snapshot) {
    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    return range.startContainer === snapshot.start && range.startOffset === snapshot.startOffset &&
      range.endContainer === snapshot.end && range.endOffset === snapshot.endOffset;
  }

  function watchHandoff(snapshot, document, onChange) {
    if (!snapshot?.range || snapshot.observer || !safeRange(snapshot.range, document)) return false;
    const members = new Set();
    if (
      !forRange(snapshot.range, document, (node) => {
        members.add(node);
        return true;
      })
    ) return false;
    const root = snapshot.range.commonAncestorContainer;
    const intersects = (node) => {
      try {
        return snapshot.range.intersectsNode(node);
      } catch (_) {
        return false;
      }
    };
    const includesMember = (node) => {
      const stack = [node];
      let visited = 0;
      while (stack.length) {
        const item = stack.pop();
        if (members.has(item) || ++visited > limit) return true;
        for (let child = item.firstChild; child; child = child.nextSibling) stack.push(child);
      }
      return false;
    };
    const relevant = (record) => {
      if (record.type === "attributes" || record.type === "characterData") {
        return record.target === root || record.target.contains?.(root) ||
          members.has(record.target) || intersects(record.target);
      }
      if (record.type !== "childList") return false;
      return [...record.removedNodes].some(includesMember) ||
        [...record.addedNodes].some((node) => members.has(node) || intersects(node));
    };
    let observer;
    try {
      observer = new document.defaultView.MutationObserver((records) => {
        if (records.some(relevant)) {
          snapshot.changed = true;
          onChange?.();
        }
      });
      const attributes = [
        "contenteditable",
        "hidden",
        "aria-hidden",
        "inert",
        "class",
        "style",
        "open",
        "dir",
      ];
      observer.observe(root, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: attributes,
      });
      // 选区祖先的外观或保护属性也会影响整段，但不监听其其他子树。
      for (let ancestor = root.parentElement; ancestor; ancestor = ancestor.parentElement) {
        observer.observe(ancestor, { attributes: true, attributeFilter: attributes });
      }
      snapshot.observer = observer;
      snapshot.observerFilter = relevant;
      return true;
    } catch (_) {
      observer?.disconnect();
      return false;
    }
  }

  function unwatchHandoff(snapshot) {
    snapshot?.observer?.disconnect();
    if (snapshot) {
      snapshot.observer = null;
      snapshot.observerFilter = null;
    }
  }

  function valid(snapshot, document, { allowCollapsed = false, maxAge = Infinity } = {}) {
    const pending = snapshot?.observer?.takeRecords() || [];
    if (pending.some((record) => !snapshot.observerFilter || snapshot.observerFilter(record))) {
      snapshot.changed = true;
    }
    if (
      !snapshot || snapshot.changed ||
      Date.now() - snapshot.created > maxAge || snapshot.url !== document.location.href ||
      snapshot.range.startContainer !== snapshot.start ||
      snapshot.range.endContainer !== snapshot.end ||
      snapshot.range.startOffset !== snapshot.startOffset ||
      snapshot.range.endOffset !== snapshot.endOffset ||
      !safeRange(snapshot.range, document) ||
      (snapshot.rangeText !== null && snapshot.range.toString() !== snapshot.rangeText)
    ) return false;
    const selection = document.defaultView.getSelection();
    if (!selection || selection.rangeCount > 1) return false;
    if (!selection.rangeCount || selection.isCollapsed) return allowCollapsed;
    return sameSelection(selection, snapshot) &&
      (snapshot.text === null || selection.toString() === snapshot.text);
  }

  function materialize(snapshot, document, allowPanelRestore = false) {
    if (!valid(snapshot, document, { allowCollapsed: allowPanelRestore, maxAge: 30000 })) {
      return false;
    }
    const selection = document.defaultView.getSelection();
    if (!sameSelection(selection, snapshot)) {
      if (!allowPanelRestore) return false;
      // 仅本次授权面板切焦折叠时恢复同一范围；不聚焦、滚动或访问剪贴板。
      selection.setBaseAndExtent(
        snapshot.anchorNode,
        snapshot.anchorOffset,
        snapshot.focusNode,
        snapshot.focusOffset,
      );
    }
    if (!sameSelection(selection, snapshot)) return false;
    const text = selection.toString();
    if (snapshot.text !== null && text !== snapshot.text) return false;
    snapshot.text = text;
    snapshot.rangeText = snapshot.range.toString();
    snapshot.observer?.disconnect();
    snapshot.observer = null;
    snapshot.observerFilter = null;
    return Boolean(snapshot.text);
  }

  function release(snapshot) {
    unwatchHandoff(snapshot);
  }

  function viewport(view) {
    const root = view.document.documentElement;
    const dimension = (...values) => {
      const available = values.filter((value) => Number.isFinite(value) && value > 0);
      return available.length ? Math.min(...available) : 1;
    };
    return {
      width: dimension(view.innerWidth, root?.clientWidth),
      height: dimension(view.innerHeight, root?.clientHeight),
    };
  }

  function clip(rect, node, view, size = viewport(view)) {
    let left = Math.max(0, rect.left), right = Math.min(size.width, rect.right);
    let top = Math.max(0, rect.top), bottom = Math.min(size.height, rect.bottom);
    for (let element = node.parentElement; element; element = element.parentElement) {
      const style = view.getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      if (["hidden", "clip", "scroll", "auto"].includes(style.overflowX)) {
        left = Math.max(left, bounds.left);
        right = Math.min(right, bounds.right);
      }
      if (["hidden", "clip", "scroll", "auto"].includes(style.overflowY)) {
        top = Math.max(top, bounds.top);
        bottom = Math.min(bottom, bounds.bottom);
      }
    }
    return right > left && bottom > top ? { left, right, top, bottom } : null;
  }

  function anchor(snapshot, view) {
    let last = null, selectionTop = Infinity;
    const document = view.document;
    const size = viewport(view);
    if (
      !forRange(snapshot.range, document, (node) => {
        if (node.nodeType !== 3 || !node.length) return true;
        const range = document.createRange();
        range.setStart(node, node === snapshot.start ? snapshot.startOffset : 0);
        range.setEnd(node, node === snapshot.end ? snapshot.endOffset : node.length);
        for (const rect of range.getClientRects()) {
          const visible = clip(rect, node, view, size);
          if (visible) {
            selectionTop = Math.min(selectionTop, visible.top);
            last = visible;
          }
        }
        return true;
      })
    ) return null;
    return last ? { ...last, selectionTop } : null;
  }

  globalThis.BrowserToolboxSmartSelectionSource = Object.freeze({
    current,
    valid,
    watchHandoff,
    unwatchHandoff,
    materialize,
    release,
    pointInside,
    safeRange,
    anchor,
    viewport,
  });
})();
