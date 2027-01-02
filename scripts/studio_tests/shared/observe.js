// SPDX-License-Identifier: GPL-3.0-or-later
// 仅保留事件种类和扩展源码位置，异常消息和控制台实参可能带有文档正文。
export function incident(kind, source, location = {}, injection = null) {
  const file = /^chrome-extension:\/\/[^/]+\/([\w./-]+\.js)(?:[?#]|$)/.exec(location.url)?.[1];
  return {
    kind,
    source,
    file: file ?? null,
    line: location.lineNumber == null ? null : location.lineNumber + 1,
    injection,
  };
}
export function failure(error) {
  const kind =
    ["AssertionError", "TypeError", "TimeoutError", "SyntaxError", "ReferenceError"].includes(
        error?.name,
      )
      ? error.name
      : "Error";
  const locations = [
    ...String(error?.stack ?? "").matchAll(
      /(?:^|[/( ])((?:scripts|tests)\/[\w./-]+\.js|专项\.js):(\d+):(\d+)/gm,
    ),
  ].slice(0, 6).map((m) => m.slice(1).join(":"));
  return { kind, locations };
}
// CSS.enable 会触发 Chromium 检查器按当前文档地址重读缓存。
// 在空白页启用，随目标关闭释放。只复用会话，每帧仍重新取文档、节点和平台字体。
const prepared = new WeakMap();
export async function prepareDocsMetrics(page) {
  if (page.url() !== "about:blank" || prepared.has(page)) {
    throw new Error("字体采样必须在导航前初始化一次");
  }
  const session = await page.createCDPSession();
  try {
    await session.send("DOM.enable");
    await session.send("CSS.enable");
    prepared.set(page, session);
  } catch (error) {
    await session.detach();
    throw error;
  }
}

export async function metrics(p) {
  // 选择真实界面的各层节点。独立画布只测量固定字符串，既不写入文档也不读取用户正文。
  const selectors = [
    "textarea",
    "pre",
    "code",
    ".s02-source",
    ".s02-mirror",
    ".s02-gutter",
    ".s02-result",
    ".s02-overlay",
    ".s02-result span",
    ".s02-numbers",
    ".s01-source",
    ".s01-mirror",
    ".s01-doc code",
    ".s04-pattern",
    ".s04-sample",
    ".s04-preview",
  ];
  const start = performance.now();
  const data = await p.evaluate(async (selectors) => {
    await document.fonts.ready;
    const tab = await globalThis.chrome?.tabs?.getCurrent?.();
    const root = document.documentElement, el = document.activeElement;
    const style = getComputedStyle(root);
    const rect = (node) => {
      if (!node) return null;
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      codeLayers: selectors.flatMap((selector) => {
        const node = document.querySelector(selector);
        if (!node) return [];
        const css = getComputedStyle(node);
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.font = [css.fontStyle, css.fontWeight, css.fontSize, css.fontFamily].join(" ");
        ctx.fontKerning = css.fontKerning;
        if (css.letterSpacing !== "normal") ctx.letterSpacing = css.letterSpacing;
        return [{
          selector,
          visible: node.checkVisibility(),
          font: ctx.font,
          fontSize: css.fontSize,
          weight: css.fontWeight,
          family: css.fontFamily,
          letterSpacing: css.letterSpacing,
          lineHeight: css.lineHeight,
          rect: rect(node),
          spaces: ctx.measureText("   ").width,
          chinese: ctx.measureText("计算").width,
          scroll: {
            top: node.scrollTop,
            left: node.scrollLeft,
            range: node.scrollWidth - node.clientWidth,
          },
          iii: ctx.measureText("iii").width,
          WWW: ctx.measureText("WWW").width,
        }];
      }),
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
      scrollWidth: root.scrollWidth,
      scrollHeight: root.scrollHeight,
      lang: root.lang,
      uiLanguage: globalThis.chrome?.i18n?.getUILanguage?.() ?? null,
      language: navigator.language,
      theme: root.dataset.btTheme ?? null,
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
      background: getComputedStyle(document.body).backgroundColor,
      colorScheme: style.colorScheme,
      cssZoom: style.zoom,
      visualScale: visualViewport?.scale,
      font: style.fontFamily,
      fontSize: style.fontSize,
      focus: { tag: el?.tagName, id: el?.id, active: document.hasFocus(), rect: rect(el) },
      main: rect(document.querySelector("main")),
      tabZoom: Number.isInteger(tab?.id) ? await chrome.tabs.getZoom(tab.id) : null,
    };
  }, selectors);
  const sampled = performance.now();
  const existing = prepared.get(p);
  const session = existing ?? await p.createCDPSession();
  try {
    if (!existing) {
      await session.send("DOM.enable");
      await session.send("CSS.enable");
    }
    const { root } = await session.send("DOM.getDocument");
    const { nodeIds } = await session.send("DOM.querySelectorAll", {
      nodeId: root.nodeId,
      selector: "body, h1, h2, button, textarea, pre, code, label, .pane-title",
    });
    const fonts = new Set();
    for (const nodeId of nodeIds.slice(0, 40)) {
      const result = await session.send("CSS.getPlatformFontsForNode", { nodeId });
      for (const font of result.fonts) if (font.glyphCount) fonts.add(font.familyName);
    }
    for (const item of data.codeLayers) {
      const { nodeId } = await session.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector: item.selector,
      });
      if (!nodeId) {
        item.platformFonts = null;
        continue;
      }
      const { fonts: local } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
      item.platformFonts = local.filter((font) => font.glyphCount).map((
        { familyName, glyphCount, postScriptName },
      ) => ({ familyName, glyphCount, postScriptName }));
      for (const font of item.platformFonts) fonts.add(font.familyName);
    }
    return {
      ...data,
      evaluateMs: sampled - start,
      cdpMs: performance.now() - sampled,
      platformFonts: [...fonts],
    };
  } finally {
    if (!existing) await session.detach();
  }
}
