// 工具图标工厂：所有图标都来自本地 SVG 路径，不加载远程资源。
(function () {
  const PATHS = Object.freeze({
    capture: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5M8 8h8v8H8z",
    pipette: "m15 4 5 5m-8-2 5 5m-4-4L4 17v3h3l9-9m-2-5 3-3 4 4-3 3",
    ocr: "M3 8V4h4m10 0h4v4m0 8v4h-4M7 20H3v-4M8 8h8m-4 0v8m-2 0h4",
    toolbox: "M4 8h16v12H4zM8 8V5h8v3M2 12h20M8 12v2m8-2v2",
    braces: "M8 4H6a2 2 0 0 0-2 2v3a3 3 0 0 1-2 3 3 3 0 0 1 2 3v3a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v3a3 3 0 0 0 2 3 3 3 0 0 0-2 3v3a2 2 0 0 1-2 2h-2",
    document: "M6 3h9l3 3v15H6zM14 3v4h4M9 12h6M9 16h6",
    markdownEdit: "M14 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8M10 11l8-8 3 3-8 8-4 1z",
    codeFormat: "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
    markdown: "M3 6h18v12H3zM6 15V9l2.5 3L11 9v6m3-2 2 2 2-2m-2-4v6",
    diff: "M5 5h14M5 12h8M5 19h14M16 9l3 3-3 3",
    code: "m8 9-3 3 3 3M16 9l3 3-3 3M14 5l-4 14",
    clock: "M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
    hash: "M10 3 8 21M16 3l-2 18M4 9h16M3 15h16",
    key: "M15.5 7.5a4.5 4.5 0 1 0-8.4 2.2L3 14v3h3v3h3v-3h2.1l2.6-2.6a4.5 4.5 0 0 0 1.8-6.9ZM12 7.5h.01",
    table: "M4 5h16v14H4zM4 10h16M4 15h16M10 5v14M16 5v14",
    mouse: "M12 3.5C7.6 3.5 4 7 4 11.5v5C4 21 7.6 24.5 12 24.5s8-3.5 8-8v-5c0-4.5-3.6-8-8-8ZM12 4v8m-8 0h16",
    pointer: "M5 3l14 7-6.2 2.2L10.5 19z",
    drag: "M8 21V8a3 3 0 0 1 6 0v5-7a3 3 0 0 1 6 0v9m-7-5V6a3 3 0 0 1 6 0v7m-6-2V8a3 3 0 0 1 6 0v8m-17-4 3 3 3-3",
    wheel: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 0v5m-5 4h10",
    keyboard: "M4 6h16v12H4zM7 10h.01M10 10h.01M13 10h.01M16 10h.01M7 14h10",
    search: "M10.8 18a7.2 7.2 0 1 1 0-14.4 7.2 7.2 0 0 1 0 14.4ZM16 16l5 5",
    command: "m4 6 6 6-6 6M12 18h8",
    grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
    customizeGrid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM17.5 14v7M14 17.5h7",
    qr: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM6.5 6.5h.01M17.5 6.5h.01M6.5 17.5h.01M14 14h3v3h4v4h-3M14 18v3M21 14h.01",
    sliders: "M5 6h14M5 12h14M5 18h14M9 4v4m6 2v4m-4 6v4",
    shield: "M12 3 20 6v5c0 5-3.2 8.4-8 10-4.8-1.6-8-5-8-10V6l8-3Z",
    lock: "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3",
    info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 11v5m0-8h.01",
    arrowLeft: "M19 12H5m7-7-7 7 7 7",
    settings: "M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7ZM10.5 2h3l.6 2.2 2 .8 2-1 2 2-1 2 .8 2 2.1.5v3l-2.1.5-.8 2 1 2-2 2-2-1-2 .8-.6 2.2h-3l-.6-2.2-2-.8-2 1-2-2 1-2-.8-2-2.1-.5v-3l2.1-.5.8-2-1-2 2-2 2 1 2-.8Z",
    copy: "M9 9h10v11H9zM5 16H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v1",
    trash: "M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3",
    chevron: "m7 9 5 5 5-5",
    chevronUp: "m7 14 5-5 5 5",
    download: "M12 3v12m0 0 4-4m-4 4-4-4M5 21h14",
    restore: "M4 12a8 8 0 1 0 2.3-5.6L4 8.7M4 4v4.7h4.7",
    swap: "M4 7h16m-4-4 4 4-4 4M20 17H4m4-4-4 4 4 4",
    compress: "M9 3H3v6m0-6 7 7M15 3h6v6m0-6-7 7M9 21H3v-6m0 6 7-7M15 21h6v-6m0 6-7-7",
    expand: "M3 9V3h6M3 3l6 6m6-6h6v6m0-6-6 6M3 15v6h6m-6 0 6-6m6 6h6v-6m0 6-6-6",
    pause: "M9 4v16m6-16v16",
    play: "m8 4 12 8-12 8Z",
    sort: "M4 6h8M4 12h6M4 18h4M17 4v16m0 0 3-3m-3 3-3-3",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    tabs: "M3 5h18v14H3zM3 10h18M9 5v5",
    image: "M3 4h18v16H3zM9 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM4 18l5-4 3 2 4-5 5 5",
    highlight: "m5 14 10-11 6 6-11 10zM6 15l-3 4h7M3 22h18",
    help: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM9.5 9a2.5 2.5 0 0 1 5 0c0 1.5-2.5 2-2.5 3.5m0 3.5h.01",
    alignLeft: "M4 6h16M4 12h10M4 18h14",
    alignCenter: "M4 6h16M7 12h10M5 18h14",
    alignRight: "M4 6h16M10 12h10M6 18h14",
    undo: "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
    plus: "M12 5v14M5 12h14",
    close: "M6 6l12 12M18 6 6 18",
    arrowUp: "M12 19V5m-6 6 6-6 6 6",
    arrowDown: "M12 5v14m-6-6 6 6 6-6",
    check: "m5 13 4 4L19 7",
    external: "M7 17 17 7M9 7h8v8",
    warning: "M12 4 3 20h18L12 4Zm0 6v4m0 3h.01",
  });

  function createIcon(name, options = {}) {
    const documentRef = options.documentRef || globalThis.document;
    const svg = documentRef.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("data-bt-icon", Object.hasOwn(PATHS, name) ? name : "code");
    svg.setAttribute("class", options.className || "browser-toolbox-tool-icon");
    const path = documentRef.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", PATHS[name] || PATHS.code);
    svg.append(path);
    return svg;
  }

  globalThis.BrowserToolboxToolIcons = Object.freeze({ createIcon });
})();
