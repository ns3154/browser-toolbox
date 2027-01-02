// SPDX-License-Identifier: GPL-3.0-or-later
// 以下函数分别在独立页面执行，所有预期均由参数传入。
export async function settle() {
  await document.fonts.ready;
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

export async function zoom(value) {
  const tab = await chrome.tabs.getCurrent();
  if (value) await chrome.tabs.setZoom(tab.id, value);
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  return {
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio,
    factor: await chrome.tabs.getZoom(tab.id),
  };
}

export function inspect(row) {
  const root = document.documentElement;
  const main = document.querySelector("main.studio");
  const style = getComputedStyle(root);
  const i18n = globalThis.BrowserToolboxI18n;
  const dark = matchMedia("(prefers-color-scheme: dark)").matches;
  const accent = style.getPropertyValue("--bt-accent").trim();
  const issues = [];
  const check = (ok, reason) => {
    if (!ok) issues.push(reason);
  };
  const id = main?.dataset.toolId;
  const loaded = [...document.querySelectorAll("link[data-studio-style]")].some((link) =>
    link.dataset.studioStyle === row.id &&
    link.href.endsWith("/studio/" + row.id.replace(".", "_") + "/style.css") && link.sheet?.cssRules.length
  );
  check(
    loaded && id === row.id && main.querySelector("#tool-workspace")?.childElementCount,
    "专属样式或工作区缺失",
  );
  check(document.hasFocus() && document.visibilityState === "visible", "标签未聚焦");
  check(
    i18n.locale() === row.language && root.lang === row.language.replace("_", "-"),
    "语言未生效",
  );
  const titles = [globalThis.BrowserToolboxToolRegistry.get(row.id).titleKey];
  if (row.key === "21") titles.push("studio21SourceTitle", "studio21CompactTitle");
  if (row.key === "03") titles.push("studio03CustomTitle");
  check(
    titles.some((k) => main.querySelector("#tool-title")?.textContent === i18n.message(k)),
    "工具标题未本地化",
  );
  check(
    root.dataset.btTheme === row.theme && dark === (row.scheme === "dark") &&
      accent === globalThis.BrowserToolboxTheme.getPalette(row.theme, dark).accent,
    "主题或明暗色值不符",
  );
  check(
    root.scrollWidth <= root.clientWidth && document.scrollingElement.scrollLeft === 0,
    "根横滚",
  );
  return {
    id,
    loaded,
    lang: root.lang,
    theme: root.dataset.btTheme,
    dark,
    accent,
    client: root.clientWidth,
    scroll: root.scrollWidth,
    issues,
  };
}

export function buttons() {
  const visible = (el) =>
    el.getClientRects().length &&
    el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const controls = [...document.querySelectorAll("main.studio button")].filter(visible);
  const enabled = controls.filter((el) => !el.matches(":disabled"));
  const issues = [];
  let hit = 0, focused = 0, named = 0, roving = 0;
  const offsets = new Map();
  for (const el of enabled) {
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (!offsets.has(p)) offsets.set(p, [p.scrollLeft, p.scrollTop]);
    }
  }
  for (const [i, el] of enabled.entries()) {
    const label = el.getAttribute("aria-label") ||
      el.getAttribute("aria-labelledby")?.split(/\s+/).map((id) =>
        document.getElementById(id)?.textContent
      ).join(" ") || el.textContent || el.title;
    const name = el.id || el.className + "#" + i;
    if (label?.trim()) named++;
    else issues.push("无名称 " + name);
    if (el.tabIndex < 0) roving++;
    el.focus({ preventScroll: true });
    if (document.activeElement === el) focused++;
    else issues.push("不能聚焦 " + name);
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const r = el.getBoundingClientRect();
    const reachable = [0.5, 0.25, 0.75].some((x) =>
      el.contains(document.elementFromPoint(r.left + r.width * x, r.top + r.height / 2))
    );
    if (reachable) hit++;
    else issues.push("按钮被遮挡 " + name);
    if (document.scrollingElement.scrollLeft !== 0) issues.push("依赖根横滚 " + name);
  }
  for (const [p, [x, y]] of offsets) p.scrollTo({ left: x, top: y, behavior: "instant" });
  if (!enabled.length) issues.push("未找到可用按钮");
  return {
    visible: controls.length,
    disabled: controls.length - enabled.length,
    enabled: enabled.length,
    named,
    focused,
    hit,
    roving,
    issues,
  };
}

export function entryPoint() {
  const anchor = [...document.querySelectorAll("main .studio-catalog,main .studio-brand")].find(
    (el) => el.getClientRects().length && el.checkVisibility(),
  );
  if (!anchor) return null;
  anchor.focus();
  return anchor.classList.contains("studio-brand") ? ".studio-brand" : ".studio-catalog";
}

export function catalog() {
  const dialog = document.querySelector("dialog.studio-directory[open]");
  const names = [...dialog.querySelectorAll(".bt-catalog-open")].map((el) =>
    el.firstChild?.textContent || ""
  );
  return {
    count: names.length,
    longest: Math.max(...names.map((n) => n.length)),
    search: document.activeElement === dialog.querySelector(".bt-catalog-search"),
    fit: dialog.scrollWidth <= dialog.clientWidth &&
      document.documentElement.scrollWidth <= document.documentElement.clientWidth,
  };
}

export function notice(selector, key) {
  const el = document.querySelector("main.studio " + selector);
  const expected = globalThis.BrowserToolboxI18n.message(key);
  if (
    !el || !el.getClientRects().length ||
    !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
  ) return { key, ok: false };
  const range = document.createRange();
  range.selectNodeContents(el);
  const rects = [...range.getClientRects()];
  const clip = [];
  for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
    const style = getComputedStyle(p), r = p.getBoundingClientRect();
    const left = r.left + p.clientLeft, top = r.top + p.clientTop;
    if (!p.clientWidth || !p.clientHeight) continue;
    const cuts = (s) => s === "hidden" || s === "clip";
    if (
      rects.some((b) =>
        cuts(style.overflowX) && (b.left < left - 1 || b.right > left + p.clientWidth + 1) ||
        cuts(style.overflowY) && (b.top < top - 1 || b.bottom > top + p.clientHeight + 1)
      )
    ) clip.push(p.className || p.tagName);
  }
  return {
    key,
    chars: expected.length,
    lines: rects.length,
    clip,
    ok: expected !== key && !!expected.trim() && el.textContent.trim() === expected &&
      rects.length > 0 && !clip.length,
  };
}
